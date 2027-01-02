// The hub's wire contract: every type the hub, its nodes, the desktop app and the phone exchange. Kept by hand together
// with the JSON Schemas in ./schema, which the hub decodes calls with; a change edits both, and contracts.test.ts fails
// while they disagree. Lint skips this file: its comments and layout follow the schemas'.

/** The /app protocol this build speaks. */
export const PROTOCOL_VERSION = 1;

/** The /app close code when the hub stops (Going Away): redial at once, it comes back within a moment. */
export const APP_CLOSE_RESTART = 1001;

/** The start of that close's reason while an update restarts the hub: "updating to <version>". */
export const APP_CLOSE_UPDATING = "updating to ";

/** Seconds per sparkline bucket. */
export const SPARK_BUCKET_SECS = 2;

/** Buckets in a sparkline: the last minute. */
export const SPARK_BUCKETS = 30;

/** Lanes in one live frame. */
export const LIVE_MAX_LANES = 64;

/** Streamed texts in one live frame. */
export const LIVE_MAX_TEXTS = 4;

/** Machines in one live frame. */
export const LIVE_MAX_MACHINES = 20;

/**
 * The STUN servers a screen's peer gathers with, at both ends (`browser_rtc`). Public and free: no TURN, so a link
 * that can't go peer to peer stays on the hub's socket.
 */
export const RTC_STUN = ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"] as const;

/** A screen peer's binary messages are at most this big: a frame's bytes go in as many as they take. */
export const RTC_CHUNK = 64 * 1024;

/** A screen peer's node says it is there this often, a frame or not: a peer quiet for RTC_QUIET_MS is gone. */
export const RTC_HB_MS = 1_000;
export const RTC_QUIET_MS = 3_500;

/**
 * On a screen's peer, its `frames` channel (ordered), from the node, as text: a frame's head, which its `bytes`
 * follow in binary messages of at most RTC_CHUNK; and `hb` every RTC_HB_MS.
 * Not decoded by the hub: the hub only signals.
 */
export type RtcFromNode = {
  /** The frame's bytes that follow: its H.264 access unit or its JPEG. */
  bytes: number;
  control: BrowserControl;
  height: number;
  key?: boolean;
  kind: "h264" | "jpeg";
  perf?: ScreenPerf;
  seq: number;
  sessionId: BrowserSessionId;
  t: "frame";
  url?: string;
  width: number;
} | {
  t: "hb";
};

/**
 * On a screen's peer, its `input` channel (ordered), from the app: a person's input, as `browser_input` has it; the
 * ack of each frame as it lands, as `browser_frame_ack`.
 */
export type RtcFromApp = {
  input: BrowserInput;
  t: "input";
} | {
  seq: number;
  t: "ack";
};

/** The info string of a block's code fence in a lead message. */
export const BLOCK_FENCE = "fleetd-block";

/** The block schema this build speaks: every block's `v`. */
export const BLOCK_VERSION = 1;

/** Largest secret a secret ask takes. */
export const SECRET_MAX_BYTES = 65536;

/** Largest value of one project variable, plain or secret. */
export const ENV_VALUE_MAX_BYTES = 65536;

/** All of one project's variable values together. */
export const ENV_TOTAL_MAX_BYTES = 524288;

/** Largest attachment attachment_put takes. */
export const ATTACHMENT_MAX_BYTES = 26214400;

/** Largest piece of a file attachment_part and attachment_put take in one call. */
export const ATTACHMENT_PART_BYTES = 524288;

/** Most attachments one message or steer carries. */
export const ATTACHMENTS_MAX = 20;

/** Longest chat message, in UTF-16 units. */
export const CHAT_TEXT_MAX = 100000;

/** Longest steer, in UTF-16 units. */
export const STEER_TEXT_MAX = 20000;

/** How long a machine's sleep stays shown. */
export const SLEPT_SHOWN_MS = 3600000;

/** The accounts service's sign-in, under its origin (fleetd cloud's `https://accounts.<base>`): POST, JSON. */
export const ACCOUNTS_SIGN_IN_PATH = "/v1/app/sign-in";

/** The accounts service's demo sign-in for App Review (D737), answered as the sign-in is: POST, JSON. */
export const ACCOUNTS_DEMO_SIGN_IN_PATH = "/v1/app/demo-sign-in";

/** The accounts service's accept of an invitation the sign-in answered: POST, JSON. */
export const ACCOUNTS_ACCEPT_PATH = "/v1/app/accept";

/** The accounts service's team of the person's own, made by the make value the sign-in answered: POST, JSON. */
export const ACCOUNTS_TEAM_PATH = "/v1/app/team";

/** For one signed in with no workspace (the sign-in answered `make` and no teams), on the accounts service: POST `{ make }` answers what deleting their account would take, as ACCOUNTS_ACCOUNT_PATH does. A make value that ran out or was replaced is refused `signed_out` (401). */
export const ACCOUNTS_APP_ACCOUNT_PATH = "/v1/app/account";

/** The same person's delete of their account: POST `{ make, email }`, answered `{ deleted, workspaces }` as ACCOUNTS_ACCOUNT_DELETE_PATH is. */
export const ACCOUNTS_APP_ACCOUNT_DELETE_PATH = "/v1/app/account/delete";

/** The accounts service's sign-out: POST, JSON, always 204. */
export const ACCOUNTS_SIGN_OUT_PATH = "/v1/app/sign-out";

/** A team's invites by email, on the team's own address (not the accounts service's), with an owner's or admin's device key: GET lists, POST makes one, `<this>/<inviteId>/revoke` (POST) takes one back. */
export const ACCOUNTS_INVITES_PATH = "/accounts/v1/invites";

/** The person deletes their own cloud account (App Store 5.1.1(v)), asked on any of their workspaces' own address with their device key there (and as `/t/<team>/accounts/v1/account/delete` with the web app's session): POST `{ email }`, their email typed back, answered `{ deleted, workspaces }` (the workspaces deleted with it, where they were the only member). Every key and web session of theirs is revoked by then. A workspace that goes has its plan cancelled at once and its agents stopped. Refused `wrong_email`, `sole_owner`, `forbidden`, `busy`, `unavailable`, `invalid`. */
export const ACCOUNTS_ACCOUNT_DELETE_PATH = "/accounts/v1/account/delete";

/** What deleting the person's account would take, read before asking, on the same addresses as ACCOUNTS_ACCOUNT_DELETE_PATH: GET answers `{ email, deletes: [{ name, plan }], leaves: [name], blocked: [name] }`; non-empty `blocked` (the only owner of a workspace with other members) means the delete is refused `sole_owner`. */
export const ACCOUNTS_ACCOUNT_PATH = "/accounts/v1/account";

/** The team as its people see it, on the team's own address with any person's device key: GET answers AccountsTeamInfoOutput, POST `{ name }` renames it. */
export const ACCOUNTS_TEAM_INFO_PATH = "/accounts/v1/team";

/** A team deleted for good by its owner, on the team's own address with an owner's device key (and as `/t/<team>/accounts/v1/team/delete` with the web app's session): POST `{ name }`, the team's name typed again. */
export const ACCOUNTS_TEAM_DELETE_PATH = "/accounts/v1/team/delete";
/** A new empty workspace owned by the person, asked on any team's own address with their device key (and as `/t/<team>/accounts/v1/workspaces` with the web app's session): POST `{ name? }`, answered `{ team }` as POST /v1/app/team answers (the web app's with no pairing code: its session is paired in already). Refused `workspace_cap`, `rate_limited`, `forbidden`, `invalid`. */
export const ACCOUNTS_WORKSPACES_PATH = "/accounts/v1/workspaces";

/** Open on your phone's grant, on a team's own address with a person's device key (and as `/t/<team>/accounts/v1/phone` with the web app's session): POST AccountsPhoneInput, answered AccountsPhoneOutput. */
export const ACCOUNTS_PHONE_PATH = "/accounts/v1/phone";

/** The phone's trade of Open on your phone's grant, on the accounts service: POST AccountsHandoffInput, answered AccountsHandoffOutput. No auth header. */
export const ACCOUNTS_HANDOFF_PATH = "/v1/app/handoff";

/** fleetd cloud's GitHub App installed on a team (decision hosted.github-app), on the team's own address, with an owner's or admin's device key: POST answers `{ url }`, GitHub's install page to open, whose `state` only that person of that team can finish; 409 while the person's own GitHub isn't connected. */
export const GITHUB_INSTALL_PATH = "/github/v1/install";

/** The repositories fleetd cloud's GitHub App reaches for a team, newest push first, on the team's own address with any member's device key (and as `/t/<team>/github/v1/repos` with the web app's session): GET answers `{ repos: [{ owner, name, fullName, private, pushedAt?, defaultBranch, cloneUrl }], truncated? }`; 404 while the team has no installation. */
export const GITHUB_REPOS_PATH = "/github/v1/repos";

/** The web app's GitHub in one trip, as `/t/<team>/github/v1/web/connect` with its session: POST `{ return, install? }` answers `{ url }`, GitHub's sign-in (then its install page, for an owner or admin of a team with none, or with `install: true`) to navigate to; back at `return` with `?github=connected|installed|requested|failed` (and `why` when failed). 409 `already_connected` when there is nothing to do. */
export const GITHUB_WEB_CONNECT_PATH = "/github/v1/web/connect";

/** Where WorkOS sends the browser back on the desktop: `http://127.0.0.1:<any port>` then this path. */
export const ACCOUNTS_LOOPBACK_PATH = "/signin/callback";

/** Where it sends it back on the phone. */
export const ACCOUNTS_APP_REDIRECT = "fleetd://signin/callback";

/** POST /v1/app/accept: an invitation the person chose to join, by the accept value the sign-in answered. No auth header. */
export type AccountsAcceptInput = {
  accept: string;
};

/** 200: the team joined, as the sign-in answers its teams, with a pairing code for its /pair. */
export type AccountsAcceptOutput = {
  team: AccountsTeam;
};

/** A refusal from the accounts service, any non-2xx: the hub's own failure shape, its words shown as written. */
export type AccountsFailure = {
  /** Sign-in: invalid (400), signin_refused (401: a code or verifier WorkOS refused, or one used before), signin_closed (403), rate_limited (429). Demo sign-in: invalid (400), signin_refused (401: a wrong address or code, the same answer for both), signin_closed (403: the demo sign-in is off), rate_limited (429), unavailable (503: WorkOS didn't answer). Accept: invalid (400), accept_refused (401: an accept value unknown, used before or run out, or its invite revoked), failed (403: the team is at its limit of people), rate_limited (429). Team: invalid (400), make_refused (401: a make value unknown, used before or run out), already_own (409: the person has a team of their own), rate_limited (429). Invites: invalid (400: not an email, or no such role), forbidden (403: not an owner's or admin's device, or an admin naming an owner), failed (403: the team is at its limit of people), not_found (404: no such open invite), already_invited (409), already_member (409: the email is a person of the team), invite_refused (409: WorkOS wouldn't send it), not_signed_in_team (409: a team with no sign-in). */
  code: string;
  fix?: string;
  message: string;
};

/** POST /v1/app/demo-sign-in: App Review's sign-in to the demo team (D737), the address and the fixed review code typed in the phone app, and this device's name. It answers exactly as /v1/app/sign-in does (AccountsSignInOutput), with the demo team alone; no auth header. */
export type AccountsDemoSignInInput = {
  /** The fixed review code, as typed. */
  code: string;
  /** Names the key the team's /pair makes: the phone's name. */
  deviceName: string;
  /** The demo address as typed, trimmed; the service compares it case-insensitively. */
  email: string;
};

/** POST /v1/app/handoff on the accounts service: the grant a QR code from Open on your phone carried, and this phone's name. No auth header. */
export type AccountsHandoffInput = {
  /** Names the key each team's /pair makes: the phone's name. */
  deviceName: string;
  /** `fp_` and 43 base64url characters: 32 random bytes. */
  grant: string;
};

/** 200: the account the grant was minted for and each of its teams whose minting key still works, each with a pairing code for its /pair, as AccountsSignInOutput answers them but with no WorkOS session: the phone's sign-in is its own device keys. Refused `handoff_refused` (410) for a grant unknown, used or run out, and `rate_limited` (429). */
export type AccountsHandoffOutput = {
  email: string;
  /** The id of the team the QR code was shown in (one of `teams`): the phone opens it first. */
  picked?: string;
  teams: AccountsTeam[];
};

/** An open invite by email: sent, not yet used, revoked or run out. */
export type AccountsInvite = {
  createdAt: Timestamp;
  /** Lowercased by the service. */
  email: string;
  expiresAt: Timestamp;
  /** `inv_` and ten hex digits. */
  inviteId: string;
  role: HubRole;
};

/** A pending invitation to a team, which the app asks the person about before joining it: "<invitedBy> invited you to <name>". */
export type AccountsInvitation = {
  /** Joins the team when sent to POST /v1/app/accept: one use, 15 minutes; each sign-in answers a fresh one. */
  accept: string;
  /** The inviter's email, never a name they typed. An invitation whose inviter has no email on record is left out. */
  invitedBy: string;
  /** The team's name, as AccountsTeam's. */
  name: string;
  role: HubRole;
};

/** POST /accounts/v1/invites on the team's own address, with an owner's or admin's device key: WorkOS emails the person, whose next sign-in with that email asks them whether to join. Only an owner names an owner. */
export type AccountsInviteCreateInput = {
  email: string;
  /** Absent: member. */
  role?: HubRole;
};

/** 200: the invite made; WorkOS has sent the email. */
export type AccountsInviteCreateOutput = {
  invite: AccountsInvite;
};

/** GET /accounts/v1/invites, with an owner's or admin's device key: the team's open invites by email, newest first. */
export type AccountsInviteListOutput = {
  invites: AccountsInvite[];
};

/** POST /accounts/v1/invites/{inviteId}/revoke, no body, with an owner's or admin's device key: the invite taken back, here and at WorkOS. */
export type AccountsInviteRevokeOutput = {
  revoked: string;
};

/** POST /accounts/v1/phone's body: nothing for a new grant, or one of the same account's, still unused, for this team to join: the phone then gets this team too. Each team is asked with the device's own key there. */
export type AccountsPhoneInput = {
  grant?: string;
};

/** POST /accounts/v1/phone on a team's own address with a person's device key (and as `/t/<team>/accounts/v1/phone` with the web app's session): a grant for Open on your phone's QR code, good once until `expiresAt` (two minutes). The device's last one still unused stays good until its own end; any older stops. Given a grant, that grant again, once this team is in it. Refused `forbidden` (403) for a key that isn't a cloud account's, `handoff_refused` (410) for a given grant that can't be joined. */
export type AccountsPhoneOutput = {
  expiresAt: Timestamp;
  /** `fp_` and 43 base64url characters: 32 random bytes. */
  grant: string;
};

/** POST /v1/app/sign-in: what WorkOS sent the browser back with, and this device's name. The service redeems the code with WorkOS itself and keeps no token it got; no auth header. */
export type AccountsSignInInput = {
  /** WorkOS's authorization code, from the redirect. */
  code: string;
  /** The PKCE verifier (RFC 7636) whose S256 challenge the authorize URL carried. */
  codeVerifier: string;
  /** Names the key each team's /pair makes: the computer's or phone's name. */
  deviceName: string;
  /** Move to the cloud's sign-in: each team the person owns comes with `empty`, and when none of them is empty the service makes them a new one for the move (the same one again on a retry). */
  move?: boolean;
  /** Exactly the redirect_uri the authorize URL carried: a loopback `http://127.0.0.1:<port>/signin/callback` or `fleetd://signin/callback`. */
  redirectUri: string;
};

/** 200: who signed in, every team they are in, each with a pairing code for its /pair, and apart from them each invitation they haven't answered, which joins nothing until the person accepts it (POST /v1/app/accept). A first sign-in with no invitation pending makes the person's team in the same call. */
export type AccountsSignInOutput = {
  email: string;
  /** Absent: none. Each pending invitation to a team, not joined: it carries no pairing code. */
  invitations?: AccountsInvitation[];
  /** Makes a team of the person's own when sent to POST /v1/app/team: offered only to someone in no team of their own (one who came by an invitation), one use, 15 minutes; each sign-in answers a fresh one. */
  make?: string;
  /** The id of the team the person used last (as the cloud last saw them in it, or picked it on fleetd's own workspace picker), when they are in several and have used one (one of `teams`): the app opens it first, and its workspace picker preselects it. */
  picked?: string;
  /** WorkOS's session id, which sign-out ends. The app keeps it and the email, nothing else of WorkOS. */
  sessionId: string;
  /** The person's own teams: never one they were only invited to. Empty only while an invitation is pending. */
  teams: AccountsTeam[];
};

/** POST /v1/app/sign-out: the session to end. */
export type AccountsSignOutInput = {
  sessionId: string;
};

/** One team of the person's. */
export type AccountsTeam = {
  /** Answered to a sign-in with `move`, for a team the person owns: true while it holds no data, so a hub's move may go into it. */
  empty?: boolean;
  /** The team's id in the service. */
  id: string;
  /** True: the person made this team, at their own first sign-in. False: they joined it (an invitation accepted, here or on another device). The apps open a team on Connect a computer only when it is true; absent, as an older service answers, only a team not joined through POST /v1/app/accept at this sign-in. */
  made?: boolean;
  /** The label in its address: `<name>.<base>`. */
  name: string;
  /** A pairing code (`ABCD-2345`, or a longer one in groups of four: `ABCD-2345-WXYZ-6789`) for this person on this team: one use, 15 minutes. */
  pairingCode: string;
  /** The team's hub address, an https origin with no path (http only on 127.0.0.1, for tests). */
  url: string;
};

/** POST /accounts/v1/team/delete on the team's own address, with an owner's device key: the team deleted for good, its name typed again (what people call it, or its address's name). Refused `forbidden` for anyone but an owner, `wrong_name` and `running` while any of its agents runs. */
export type AccountsTeamDeleteInput = {
  name: string;
};

/** 200: the team is deleted; the name it went by. */
export type AccountsTeamDeleteOutput = {
  deleted: string;
};

/** GET /accounts/v1/team on the team's own address, with any person's device key (and as `/t/<team>/accounts/v1/team` with the web app's session): the team as its people see it, and what the workspace picker after sign-in says of it (`bots` and `people` absent from a cloud older than the picker). POST `{ name }` there renames it (an owner's or admin's key). */
export type AccountsTeamInfoOutput = {
  /** Its address: `<name>.<base>`, e.g. `acme.fleetd.dev`. */
  address: string;
  /** Its bots: 0 is a new, empty workspace. */
  bots?: number;
  /** Whether the caller may rename it (an owner or admin). */
  canRename: boolean;
  /** When the caller came into it (made it, or joined), in ms since the epoch. */
  joinedMs?: number;
  /** True: the caller made it; false: they joined it. */
  made?: boolean;
  /** What its people call it: its title, else its address's name. */
  name: string;
  /** Its people still in it, the caller among them. */
  people?: number;
  /** When the caller last used it (the app in use there, or picked on the workspace picker), in ms since the epoch. Absent: not used since the cloud began keeping it. */
  usedMs?: number;
};

/** POST /v1/app/team: a team of the person's own, by the make value the sign-in answered. No auth header. */
export type AccountsTeamInput = {
  make: string;
};

/** 200: the team made, as the sign-in answers its teams, with a pairing code for its /pair. */
export type AccountsTeamOutput = {
  team: AccountsTeam;
};

export type ActionItem = {
  at: Timestamp;
  /** Only when the runner reports one or the output says "Exit code N". */
  exitCode?: number;
  failed: boolean;
  kind: ActionKind;
  outputTail?: string;
  status: ActionStatus;
  /** The command, path or tool. */
  summary: string;
  /**
   * A tool call's: what it acted on, a file's path, a search's pattern, a page's URL or a web search's words. Absent
   * from older workspaces.
   */
  target?: string;
};

export type ActionKind = "command" | "file_change" | "tool_call" | "other";

export type ActionStatus = "completed" | "failed" | "running";

export type ActionsListInput = {
  failedOnly?: boolean;
  limit?: number;
  machineId: MachineId;
  threadId: ThreadId;
};

export type ActionsListOutput = {
  /** Newest first. */
  actions: ActionItem[];
  next?: string;
  truncated?: boolean;
};

/** What a lane is doing now, literally. */
export type Activity = {
  kind: "command";
  text: string;
} | {
  kind: "edit";
  path: string;
} | {
  kind: "read";
  path?: string;
  pattern?: string;
} | {
  detail?: string;
  kind: "tool";
  name: string;
  server?: string;
} | {
  detail?: string;
  kind: "web";
} | {
  kind: "planning";
} | {
  kind: "writing";
  /** Words of the message streaming now, so the apps can say how far the reply is ("Writing… 120 words"). Absent before its first word, and from older hubs. */
  words?: number;
} | {
  kind: "thinking";
} | {
  kind: "compacting";
} | {
  attempt: number;
  kind: "retrying";
  of: number;
  reason: string;
  /** When the node's own retry goes, when it is waiting for one: the chat says when. */
  retryAt?: Timestamp;
} | {
  /** A hosted agent's computer starting: "Starting its computer", "Cloning the repo", "Running setup". */
  kind: "starting";
  /** Its start's step; absent from older hubs and starts that don't say it. */
  step?: StartStep;
  /** When the whole start began, so how long it has taken counts from there on every device. */
  startedAt?: Timestamp;
  /** Its last try failed: why, and when it is tried again by itself. */
  failed?: StartFailed;
  text: string;
  /** How long a whole start like this one usually takes, measured from starts that went through; absent without enough. */
  usualMs?: number;
};

export type ActivityNow = {
  activity: Activity;
  since: Timestamp;
};

/**
 * Who a PR's author or merger was, by the git host's account type: git authorship can't tell, because agents commit
 * under the person's own identity.
 */
export type ActorKind = "human" | "bot" | "train" | "unknown";

/** An address's sealed fields; each part a fill finds a field for. */
export type AddressSecret = {
  city?: string;
  country?: string;
  email?: string;
  line1?: string;
  line2?: string;
  name?: string;
  organization?: string;
  phone?: string;
  postalCode?: string;
  region?: string;
};

/** An agent at work: the client fills in its live state. Exactly one of `taskId` and `threadRef`. */
export type AgentBlock = {
  taskId?: TaskId;
  threadRef?: ThreadRef;
};

export type AgentKeyInfo = {
  /** The phone app this device last said it runs (`app_build_report`). Absent for any other device, and from older hubs. */
  app?: AppBuild;
  createdAt: Timestamp;
  grants: Grant[];
  keyId: string;
  /** Absent means "agent". */
  kind?: KeyKind;
  lastUsedAt?: Timestamp;
  name: string;
  /** The person a human key belongs to. Absent for an agent key, and from a hub before people. */
  person?: PersonRef;
  prefix: string;
  revokedAt?: Timestamp;
};

/** One agent of an order: a task, or the project's lead. */
export type AgentLane = {
  branch?: string;
  effort?: Effort;
  endedAt?: Timestamp;
  /** It runs in its model's fast mode. */
  fast?: true;
  laneId: string;
  /** Live values at snapshot time. */
  live?: LiveLane;
  model?: string;
  /** It runs in its model's Ultrafast mode (OpenAI's `ultrafast` service tier). */
  ultrafast?: true;
  /** The model's short name (Sonnet 5.5, GPT-6.2 Sol Fast): the one it reports, else the one it started on. Absent from older hubs. */
  modelName?: string;
  pr?: PrRef;
  /** What it runs on: a task's own profile; a lead the one leads start on. Absent from older hubs. */
  profile?: ProfileName;
  role: AgentRole;
  /** The hosted sandbox provider it runs in ("fleetd's computers"); absent on its machine's own slots. */
  sandbox?: string;
  startedAt?: Timestamp;
  status: LaneStatus;
  /** Queued, parked or failed: why, e.g. "fleet cap: 40 of 40 running", "usage limit: resumes 14:05". */
  statusReason?: string;
  taskId?: TaskId;
  threadRef?: ThreadRef;
  title: string;
  /** Queued or idle: since when it has waited (queued since it was made, idle since its turn ended), when the hub knows. Absent from older hubs. */
  waitingSince?: Timestamp;
};

/** One agent's message to others of its project, for the person to read and audit (`agent_messages`). */
export type AgentMessage = {
  from: AgentMessageAgent;
  id: AgentMessageId;
  sentAt: Timestamp;
  /** The whole text. */
  text: string;
  /** In the order the sender named them; none for a note to the project. */
  to: AgentMessageRecipient[];
  /** A note to the whole project (`to: ["bot"]`): it has no recipients, and its agents read it in `agents`. */
  toBot?: boolean;
};

/** An agent of the project, as an agent message names it. */
export type AgentMessageAgent = {
  taskId: TaskId;
  /** Its title; absent for a recipient the project has no agent by that id. */
  title?: string;
};

export type AgentMessageId = string;

/** Where an agent message stands for one recipient. */
export type AgentMessageOutcome = "queued" | "delivered" | "held" | "woke" | "not_woken" | "refused";

/** One recipient of an agent message and where the message stands for it. */
export type AgentMessageRecipient = {
  /** Absent while queued. Delivery records a run receipt, not a read; held or woke records the wake decision. */
  at?: Timestamp;
  /** Plain words on it: "T12 has finished and isn't waiting on T9", "it answers what T12 asked", why it was refused. */
  detail?: string;
  outcome: AgentMessageOutcome;
  taskId: TaskId;
  title?: string;
};

export type AgentMessagesInput = {
  before?: AgentMessageId;
  limit?: number;
  projectRef: ProjectRef;
  taskId?: TaskId;
};

export type AgentMessagesOutput = {
  messages: AgentMessage[];
  more: boolean;
  next?: string;
  total: number;
  truncated?: boolean;
};

export type AgentRole = "lead" | "implementer" | "reader" | "reviewer" | "verifier" | "qa";

/** One agent: a task, or a project's lead, with its project. */
export type AgentRow = {
  size?: Task["size"];
  branch?: string;
  effort?: Effort;
  endedAt?: Timestamp;
  /** It runs in its model's fast mode. */
  fast?: true;
  laneId: string;
  /** Live values at snapshot time. */
  live?: LiveLane;
  model?: string;
  /** It runs in its model's Ultrafast mode (OpenAI's `ultrafast` service tier). */
  ultrafast?: true;
  /** The model's short name (Sonnet 5.5, GPT-6.2 Sol Fast): the one it reports, else the one it started on. Absent from older hubs. */
  modelName?: string;
  pr?: PrRef;
  /** What it runs on: a task's own profile; a lead the one leads start on. Absent from older hubs. */
  profile?: ProfileName;
  projectRef: ProjectRef;
  projectTitle: string;
  role: AgentRole;
  /** The hosted sandbox provider it runs in ("fleetd's computers"); absent on its machine's own slots. */
  sandbox?: string;
  startedAt?: Timestamp;
  status: LaneStatus;
  /** Queued, parked or failed: why, e.g. "fleet cap: 40 of 40 running", "usage limit: resumes 14:05". */
  statusReason?: string;
  taskId?: TaskId;
  threadRef?: ThreadRef;
  title: string;
  /** Queued or idle: since when it has waited (queued since it was made, idle since its turn ended), when the hub knows. Absent from older hubs. */
  waitingSince?: Timestamp;
  /** The work it belongs to; `live { focus }` with it streams this agent's text too. Absent for a lead. */
  workstreamId?: WorkstreamId;
};

export type AgentWorkInput = {
  before?: string;
  limit?: number;
  machineId: MachineId;
  threadId: ThreadId;
};

export type AgentWorkOutput = {
  /** Pass back as `before` for the page before this one; absent when there is nothing older. */
  before?: string;
  next?: string;
  /** A run of it is active now. */
  running: boolean;
  steps: WorkStep[];
  truncated?: boolean;
};

/**
 * `agents.cap` data: a project's max agents or the fleet cap changed. The event's summary is the one quiet line its
 * chat shows.
 */
export type AgentsCapData = {
  from: number;
  /** Agents told to push their work and wait (`pauseExtras`). */
  paused?: TaskId[];
  /** Absent for the fleet cap. */
  projectRef?: ProjectRef;
  queued: number;
  /** The project's agents (or, for the fleet cap, every slot) running and queued just after the change. */
  running: number;
  to: number;
};

export type AgentsListInput = {
  endedSince?: Timestamp;
  projectRef?: ProjectRef;
};

export type AgentsListOutput = {
  agents: AgentRow[];
  at: Timestamp;
  next?: string;
  truncated?: boolean;
};

/** Leads and Agents (Settings › AI): a workspace's picks, or a bot's own. */
export type AiBotPicks = {
  /** Absent: the bot follows the workspace's. */
  agents?: AiPick;
  /** Absent: the bot follows the workspace's. */
  leads?: AiPick;
};

/** An endpoint's own id, made as it is added. */
export type AiConnectionId = string;

/** A model's ID as its endpoint names it. */
export type EndpointModelId = string;

/** A way of asking an endpoint answers: chat completions, OpenAI Responses, Anthropic Messages. */
export type KnownAiConnectionKind = "chat" | "responses" | "messages";
/** KnownAiConnectionKind, or a value from a newer hub. */
export type AiConnectionKind = KnownAiConnectionKind | (string & {});

/** Dollars per million tokens, as the endpoint publishes them. */
export type AiConnectionPrice = {
  cacheRead?: number;
  cacheWrite?: number;
  input: number;
  output: number;
};

/** One model of an endpoint. An absent field: the endpoint's list doesn't say. */
export type AiConnectionModel = {
  /** Tokens. A model without one asks for it before it is switched on. */
  context?: number;
  /** A person typed the context size. */
  contextSet?: true;
  /** The level a pin starts at. */
  defaultEffort: Effort;
  /** The reasoning levels it is offered at, lowest first: a person's, else the list's, else low, medium and high. */
  efforts: Effort[];
  /** The levels the endpoint's list names, which Reset goes back to; empty: it takes none. */
  effortsSaid?: Effort[];
  /** A person chose the levels. */
  effortsSet?: true;
  /** A person switched it on: the pickers, the Models list and Auto may use it. */
  enabled: boolean;
  /** The endpoint no longer lists it. */
  gone?: true;
  id: EndpointModelId;
  images?: boolean;
  /** Who made it, only to group a long list by. */
  maker?: string;
  maxOutput?: number;
  /** What a pick names: `@<connection id>/<id>`. */
  model: ModelName;
  name: string;
  price?: AiConnectionPrice;
  /** Its price depends on what it routes to. */
  priceVaries?: true;
  /** False: it can't be switched on. */
  tools?: boolean;
  /** A person added its ID: it can be removed. */
  typed?: true;
  /** Whose picks name it, in plain words, as `AiModelsEntry.usedBy`. */
  usedBy?: string[];
};

/** Why an endpoint's work waits: its key was refused, its credit is used up, it is at a limit, or it doesn't answer. */
export type KnownAiConnectionTrouble = "key" | "credit" | "limit" | "unreachable";
/** KnownAiConnectionTrouble, or a value from a newer hub. */
export type AiConnectionTrouble = KnownAiConnectionTrouble | (string & {});

/** What is wrong with an endpoint now. */
export type AiConnectionProblem = {
  kind: AiConnectionTrouble;
  since: Timestamp;
  /** One plain sentence. */
  text: string;
  /** When a limit ends, where the endpoint said. */
  until?: Timestamp;
};

/** A model endpoint a person added by its address, a key and a name. Its key never comes back. */
export type AiConnection = {
  /** The base its paths follow, with the endpoint's own `/v1`. */
  address: string;
  hasKey: boolean;
  id: AiConnectionId;
  /** What it answered at its last test. */
  kinds: AiConnectionKind[];
  /** How many models it lists: `ai_connection_models_get` has them all. */
  listed: number;
  /** Machines that don't hold its key yet. */
  missingOn?: MachineId[];
  /** The models switched on, added by hand or changed. */
  models: AiConnectionModel[];
  name: string;
  problem?: AiConnectionProblem;
  /** Its last test that passed. */
  testedAt: Timestamp;
};

/** The field a failed test is about. */
export type KnownAiConnectionFailureAt = "address" | "key" | "model" | "context";
/** KnownAiConnectionFailureAt, or a value from a newer hub. */
export type AiConnectionFailureAt = KnownAiConnectionFailureAt | (string & {});

/** Why a test failed. Nothing was saved. */
export type AiConnectionFailure = {
  at: AiConnectionFailureAt;
  /** One plain sentence. */
  text: string;
};

/** A test's outcome: `failure`, `needsModel`, or neither when it passed and was saved. */
export type AiConnectionTried = {
  /** As saved; with a failed test of a saved one, as it was. */
  connection?: AiConnection;
  failure?: AiConnectionFailure;
  /** It lists no models: call again with `model`. Nothing was saved. */
  needsModel?: true;
  next?: string;
  truncated?: boolean;
};

/** A model ID a person typed, with its context size in tokens. */
export type AiConnectionTypedModel = {
  /** At least 32,000. */
  context: number;
  id: EndpointModelId;
};

export type AiConnectionsGetInput = { [key: string]: unknown };

export type AiConnectionsGetOutput = {
  /** The caller may add and change endpoints: an owner or admin. */
  canEdit: boolean;
  /** By name. */
  connections: AiConnection[];
  next?: string;
  truncated?: boolean;
};

/** Every model of one endpoint, for its page's search. */
export type AiConnectionModelsGetInput = {
  connectionId: AiConnectionId;
};

export type AiConnectionModelsGetOutput = {
  models: AiConnectionModel[];
  next?: string;
  truncated?: boolean;
};

/** Test an address and add it: nothing is saved unless the test passes. */
export type AiConnectionAddInput = {
  address: string;
  /** Where the address lists no models: the one to test with. It is switched on. */
  model?: AiConnectionTypedModel;
  name: string;
  /** The key, sealed to each machine. Absent: the endpoint takes none. */
  sealed?: ClaudeSeal[];
};

export type AiConnectionAddOutput = AiConnectionTried;

/** Change an endpoint: another address or key is tested first and saved only when the test passes. */
export type AiConnectionSetInput = {
  address?: string;
  connectionId: AiConnectionId;
  /** As in `ai_connection_add`. */
  model?: AiConnectionTypedModel;
  name?: string;
  /** Forget the key: the endpoint takes none. */
  noKey?: true;
  /** The new key, sealed to each machine. Absent: the saved one stays; an address on another host needs one, or `noKey`. */
  sealed?: ClaudeSeal[];
};

export type AiConnectionSetOutput = AiConnectionTried;

/** Test a saved endpoint again and read its models anew. */
export type AiConnectionTestInput = {
  connectionId: AiConnectionId;
};

export type AiConnectionTestOutput = AiConnectionTried;

/** Remove an endpoint, its key and its models: a pick of one goes to Auto. */
export type AiConnectionRemoveInput = {
  connectionId: AiConnectionId;
};

export type AiConnectionRemoveOutput = AiConnectionsGetOutput;

/** Add a model ID the endpoint doesn't list, once one tiny request on it worked. It is switched on. */
export type AiConnectionModelAddInput = {
  connectionId: AiConnectionId;
  /** At least 32,000. */
  context: number;
  id: EndpointModelId;
};

export type AiConnectionModelAddOutput = AiConnectionTried;

/** Switch a model on or off, or set what its endpoint's list leaves out. */
export type AiConnectionModelSetInput = {
  connectionId: AiConnectionId;
  /** At least 32,000. */
  context?: number;
  /** null: the list's again. */
  efforts?: Effort[] | null;
  enabled?: boolean;
  id: EndpointModelId;
};

export type AiConnectionModelSetOutput = {
  connection: AiConnection;
  next?: string;
  truncated?: boolean;
};

/** Remove a model ID a person added, or one the endpoint no longer lists: a pick of it goes to Auto. */
export type AiConnectionModelRemoveInput = {
  connectionId: AiConnectionId;
  id: EndpointModelId;
};

export type AiConnectionModelRemoveOutput = AiConnectionModelSetOutput;

/** What a start of a coding tool on a machine left out of its flags and variables: the tool no longer takes them. */
export type ToolOptionsDrop = {
  at: Timestamp;
  machineId: MachineId;
  /** `--search`, `HTTPS_PROXY`: never a value. */
  names: string[];
};

/** A variable a coding tool starts with. Its value is on the machines alone and never shown. */
export type ToolOptionsVariable = {
  /** Machines without its value yet. */
  missingOn?: MachineId[];
  name: string;
};

/** The command-line flags and environment variables fleetd starts one coding tool with beside its own. */
export type ToolOptionsEntry = {
  /** Absent: every machine's last start took them all. */
  dropped?: ToolOptionsDrop[];
  /** As typed; empty for none. */
  flags: string;
  name: string;
  /** `claude`, `codex`, `antigravity`, `grok`, `opencode`, or one from a newer hub. */
  tool: string;
  variables: ToolOptionsVariable[];
};

export type ToolOptionsGetInput = { [key: string]: unknown };

export type ToolOptionsGetOutput = {
  /** The caller may change them: an owner or admin. */
  canEdit: boolean;
  next?: string;
  /** Every coding tool fleetd runs. */
  tools: ToolOptionsEntry[];
  truncated?: boolean;
};

/** A variable as it is to be. */
export type ToolOptionsSetVariable = {
  name: string;
  /** Its value, sealed to each machine. Absent: the saved one stays. */
  sealed?: ClaudeSeal[];
};

/** One coding tool's flags and variables as they are to be, in place of the saved ones: a variable not named here goes. */
export type ToolOptionsSetInput = {
  flags: string;
  tool: string;
  variables: ToolOptionsSetVariable[];
};

export type ToolOptionsSetOutput = {
  /** Why nothing was saved: what the tool said as it was started with them. */
  failure?: string;
  next?: string;
  /** As it is now. */
  tool: ToolOptionsEntry;
  truncated?: boolean;
};

/** The endpoint a model is on. */
export type AiModelConnection = {
  id: AiConnectionId;
  /** Who made the model, only to group a long list by. */
  maker?: string;
  /** The endpoint's own ID, to show. */
  model: EndpointModelId;
  name: string;
};

/** A pick that went to Auto because its model's endpoint, or the model, was removed. */
export type AiPickLost = {
  /** The bot's own pick; absent: the workspace's. */
  bot?: true;
  part: AiPickPart;
  /** "Kimi K3 on Acme". */
  was: string;
};

/** A company Settings › AI connects: Claude, Google Antigravity or OpenAI. */
export type KnownAiCompany = "claude" | "google" | "openai" | "xai";
/** KnownAiCompany, or a value from a newer hub. */
export type AiCompany = KnownAiCompany | (string & {});

/** A speed a model may offer beside Standard, the same model answering sooner for a higher price. */
export type KnownAiSpeed = "fast" | "ultrafast";
/** KnownAiSpeed, or a value from a newer hub. */
export type AiSpeed = KnownAiSpeed | (string & {});

export type ModelChip = {
  model: ModelName;
  effort?: Effort;
  speed?: KnownAiSpeed;
};

export type ChatChip = {
  model: ModelName;
  effort?: Effort;
  speed?: KnownAiSpeed;
  start?: number;
  end?: number;
};

export type AiChipModel = {
  connection?: AiModelConnection;
  model: ModelName;
  name: string;
  efforts: Effort[];
  speeds: KnownAiSpeed[];
};

export type AiChipCatalogInput = { [key: string]: unknown };
export type AiChipCatalogOutput = {
  models: AiChipModel[];
};

export type AiPreset = {
  model: ModelName;
  effort?: Effort;
  speed?: KnownAiSpeed;
  name: string;
};
export type AiPresetsGetInput = { [key: string]: unknown };
export type AiPresetsGetOutput = {
  presets: AiPreset[];
};
export type AiPresetAddInput = AiPreset;
export type AiPresetAddOutput = AiPresetsGetOutput;
export type AiPresetRenameInput = {
  name: string;
  newName: string;
};
export type AiPresetRenameOutput = AiPresetsGetOutput;
export type AiPresetDeleteInput = {
  name: string;
};
export type AiPresetDeleteOutput = AiPresetsGetOutput;

/** A model a pick may name (`ai_picks_get`): one switched on in Settings › AI, of a connected company. */
export type AiModel = {
  company: AiCompany;
  /** Set for a model on an endpoint a person added: `id` names both. */
  connection?: AiModelConnection;
  /** The level a pin starts at. */
  defaultEffort: Effort;
  /** The reasoning levels it takes, lowest first. */
  efforts: Effort[];
  /** From older hubs only: its fast mode as an entry of its own, `id` with fast on. */
  fast?: true;
  id: ModelName;
  /** Its short name: "Opus 5.5", "GPT-6.2 Sol". */
  name: string;
  /** Switched off in Settings › AI: listed only because a pick still names it, which keeps running on it. */
  off?: true;
  /** Claude refused it, in Claude's words: Auto skips it, and a pin on it runs the runner's own model. */
  refused?: string;
  /** The speeds a pick may run it at beside Standard, where it offers them and they would run: "fast", "ultrafast". */
  speeds?: AiSpeed[];
};

/** Add a model ID (Settings › AI): one of a company's, saved once its key's models list names it or one tiny call on it worked. */
export type AiModelAddInput = {
  company: AiCompany;
  /** The provider's own ID: `claude-…`, `gemini-…` or `antigravity/…`, `gpt-…` or `openai/…`. Behind a proxy's routing
   * prefix, Claude's as it is (`cyber/claude-…`), Google's and OpenAI's after their runner's prefix
   * (`antigravity/cyber/gemini-…`, `openai/cyber/gpt-…`). */
  model: ModelName;
};

export type AiModelAddOutput = AiModelsGetOutput;

/** Remove a model ID a person added; fleetd's own and a live list's stay and are switched off instead. */
export type AiModelRemoveInput = {
  model: ModelName;
};

export type AiModelRemoveOutput = AiModelsGetOutput;

/** Switch one model on or off (Settings › AI). */
export type AiModelSetInput = {
  enabled: boolean;
  /** Sent by apps from before speeds, for a fast mode's own entry: switches the model itself. */
  fast?: true;
  model: ModelName;
};

export type AiModelSetOutput = AiModelsGetOutput;

/** Where a company's list comes from: its live models list (a workspace key's), else fleetd's own. */
export type KnownAiModelSource = "live" | "fallback";
/** KnownAiModelSource, or a value from a newer hub. */
export type AiModelSource = KnownAiModelSource | (string & {});

/** One model of a company's list in Settings › AI (`ai_models_get`). */
export type AiModelsEntry = {
  /** A person added it (Add a model ID): it can be removed. */
  custom?: true;
  /** The level a pin starts at. */
  defaultEffort: Effort;
  /** The reasoning levels it takes, lowest first. */
  efforts: Effort[];
  /** On: the pickers, the lead's Models list and Auto may use it. */
  enabled: boolean;
  /** From older hubs only: its fast mode as an entry of its own, `id` with fast on. */
  fast?: true;
  id: ModelName;
  /** Its short name: "Opus 5.5", "Gemini 2.5 Pro". */
  name: string;
  /** A workspace's or a bot's Leads or Agents pick names it. */
  pinned?: true;
  /** Claude refused it, in Claude's words. */
  refused?: string;
  /** The speeds a pick may run it at beside Standard, where it offers them and they would run: "fast", "ultrafast". */
  speeds?: AiSpeed[];
  /** A pick names it at Ultrafast, which runs only on the workspace's OpenAI API key: without one it runs in Fast. */
  ultrafastAsFast?: true;
  /** Whose picks name it, in plain words, the workspace's first, then the bots' by name: "the workspace's agents",
   * "Plain's lead", "Duo's lead and agents". */
  usedBy?: string[];
};

/** One company's models in Settings › AI. */
export type AiModelsCompany = {
  company: AiCompany;
  /** The workspace runs it: a workspace key, someone's own plan or sign-in, or a machine's login (Claude). */
  connected: boolean;
  models: AiModelsEntry[];
  source: AiModelSource;
};

export type AiModelsGetInput = { [key: string]: unknown };

export type AiModelsGetOutput = {
  /** The caller may switch models and add or remove model IDs: an owner or admin. */
  canEdit: boolean;
  /** Claude, Google, OpenAI, in that order, connected or not. */
  companies: AiModelsCompany[];
  next?: string;
  truncated?: boolean;
};

/** A model, at Standard or a speed (`fast` or `ultrafast`, never both). */
export type AiModelRef = {
  fast?: true;
  model: ModelName;
  ultrafast?: true;
};

/** Leads' or Agents' pick: Auto (fleetd and the lead choose), or a model pinned at a reasoning level. */
export type AiPick =
  | {
      auto: true;
    }
  | {
      /** Its model's Fast speed. */
      fast?: true;
      model: ModelName;
      reasoning: Effort;
      /** Its model's Ultrafast speed (never with `fast`). */
      ultrafast?: true;
    };

/** Which of the two picks. */
export type AiPickPart = "leads" | "agents";

export type AiPicksGetInput = {
  /** With projectId: also that bot's own picks. */
  machineId?: MachineId;
  projectId?: ProjectId;
};

export type AiPicksGetOutput = {
  /** The workspace's Agents pick. */
  agents: AiPick;
  /** What the workspace's Leads on Auto run on now: the strongest connected model. */
  autoLead?: AiModelRef;
  /** With a bot: its own picks. */
  bot?: AiBotPicks;
  /** With a bot: the lead's current session differs from its pick (older apps). */
  leadRestart?: true;
  /** With a bot: its lead is switching sessions. */
  leadRestarting?: true;
  /** With a bot: the running session’s model, as reported by its machine. */
  leadRunning?: AiModelRef;
  /** With a bot: why its lead could not switch and what to do next. */
  leadSwitchError?: string;
  /** The workspace's Leads pick. */
  leads: AiPick;
  /** Picks that went to Auto with a removed endpoint or model, until they are picked anew. */
  lost?: AiPickLost[];
  /** What a pick may name: connected companies' models switched on, then any switched off that a pick still names (`off`). */
  models: AiModel[];
  next?: string;
  truncated?: boolean;
};

export type AiPicksSetInput = {
  /** With projectId: the bot's own pick; absent, the workspace's. */
  machineId?: MachineId;
  part: AiPickPart;
  /** null: a bot follows the workspace's again; on the workspace, Auto. */
  pick: AiPick | null;
  projectId?: ProjectId;
};

export type AiPicksSetOutput = AiPicksGetOutput;

/** One of fleetd's recommended model setups (Settings › AI & models): who leads, who works, who reviews. */
export type AiSetup = {
  agents: AiSetupModel[];
  /** Every provider it needs connected. */
  companies: AiCompany[];
  id: string;
  /** The model it pins the workspace's Leads to, at high. */
  lead: AiSetupModel;
  /** How changes are reviewed, in a few words: a line or two. */
  reviewed: string;
  reviews: AiSetupModel[];
  /** The lines it adds to memory, word for word. */
  rules: string[];
};

/** A pick as it is and as it would be, in words: "Opus 5.6, high", "Auto". */
export type AiSetupChange = {
  from: string;
  to: string;
};

/** A line memory already has that says which model or reasoning level work runs at. */
export type AiSetupConflict = {
  /** Names the line and where it is; `ai_setup_set` takes it in `replace`. */
  id: string;
  /** The line, word for word. */
  text: string;
  /** The memories it is in: "Your memory", a bot's name, either with its topic. */
  where: string[];
};

/** The lines a setup adds to or takes out of one memory, or the same few memories. */
export type AiSetupLines = {
  /** How many lines of another person's own memory this is, whose words aren't shown; `lines` is empty then. */
  hidden?: number;
  lines: string[];
  /** The memory, as it reads in a sentence: "your memory", "each bot's memory", "Shop's memory". */
  where: string;
};

/** A model a setup names. */
export type AiSetupModel = {
  company: AiCompany;
  model: ModelName;
  /** Its short name: "Opus 5.6". */
  name: string;
};

/** The setup that is on, with its words from when it was turned on. */
export type AiSetupOn = {
  /** What no longer matches it, each a short line; empty while everything does. */
  drift: string[];
  /** fleetd words this setup differently now; turning it on again takes the new words. */
  newer?: true;
  setup: AiSetup;
};

/** A bot whose own picks win over the workspace's. */
export type AiSetupOwnPick = {
  /** Its name. */
  bot: string;
  parts: AiPickPart[];
};

/** What turning a recommended setup on or off would change, changing nothing. */
export type AiSetupPreviewInput = {
  /** Its id; null: turning the one that is on off. */
  setup: string | null;
};

export type AiSetupPreviewOutput = {
  /** The lines it adds to memory, by the memory they go to. */
  adds: AiSetupLines[];
  /** The workspace's Agents pick, when it changes. */
  agents?: AiSetupChange;
  /** Lines a person may let it replace; each stays unless `ai_setup_set` names it. */
  conflicts: AiSetupConflict[];
  /** Why it can't be applied: a memory with no room for the rules. */
  full?: string;
  /** The workspace's Leads pick, when it changes. */
  leads?: AiSetupChange;
  next?: string;
  /** The bots the workspace's picks don't reach. */
  ownPicks: AiSetupOwnPick[];
  /** The lines it takes out of memory, those an earlier setup added, by the memory they are in. */
  removes: AiSetupLines[];
  /** The setup previewed; absent when turning off. */
  setup?: AiSetup;
  /** The models it switches on, off until now. */
  switchedOn: AiSetupModel[];
  truncated?: boolean;
};

/** Turn a recommended setup on or off, for owners and admins. */
export type AiSetupSetInput = {
  /** The conflicts, by id, to take out of memory; the others stay. */
  replace?: string[];
  /** Its id; null: off. */
  setup: string | null;
};

export type AiSetupSetOutput = AiSetupsGetOutput;

export type AiSetupsGetInput = { [key: string]: unknown };

export type AiSetupsGetOutput = {
  /** The caller may turn a setup on or off: an owner or admin. */
  canEdit: boolean;
  next?: string;
  on?: AiSetupOn;
  /** The setups that fit the connected providers, the recommended one first; empty with neither Claude nor OpenAI. */
  setups: AiSetup[];
  truncated?: boolean;
};

export type Amount = string;

export type AndroidHealth = {
  /** The command a person runs to fix it, when there is one. */
  fix?: string;
  /** Plain words: what is installed, or what is wrong. */
  message: string;
  state: AndroidState;
};

/** Where a node's android sessions stand, for the doctor. */
export type KnownAndroidState = "installing" | "ready" | "wanted" | "unavailable";
/** KnownAndroidState, or a value from a newer hub. */
export type AndroidState = KnownAndroidState | (string & {});

export type AntigravityMachine = {
  /** Its node said: false while it is offline, or its fleetd is too old to say without starting a sign-in. */
  checked: boolean;
  machineId: MachineId;
  /** Antigravity on the machine is signed in, on this plan ("Google AI Pro"). */
  signedIn?: string;
};

export type AntigravityStatusInput = { [key: string]: unknown };

export type AntigravityStatusOutput = {
  /** Kept empty for compatibility: a bot's GEMINI_API_KEY reaches its shell commands only, never Antigravity's login. */
  keyIn: ProjectRef[];
  /** Each machine agents run on that signs Antigravity in from the app (machine_antigravity_login). */
  machines: AntigravityMachine[];
  next?: string;
  /** The team's Gemini key, once an admin saved one (gemini_key_set): agents on Google without a bot's own run on it. */
  teamKey?: GeminiKey;
  truncated?: boolean;
};

export type AppClientMessage = {
  /** What the client takes beyond the base protocol: [`APP_DEFLATE`]. An older hub ignores it. */
  features?: string[];
  key: string;
  t: "auth";
} | {
  t: "snapshot";
} | {
  cursor: EventSeq;
  t: "events";
} | {
  id: string;
  input: unknown;
  /** The call's request id: the workspace times the call under it and names it in its log when the call is slow. */
  rid?: string;
  t: "call";
  tool: string;
} | {
  agent?: string;
  board: boolean;
  focus?: WorkstreamId;
  t: "live";
} | {
  project?: ProjectRef;
  t: "chat";
} | {
  focused: boolean;
  /** Chosen by the client; the hub echoes it only on the error for a frame it can't read. */
  id?: string;
  input: boolean;
  project?: ProjectRef;
  t: "presence";
} | {
  /**
   * Sent only to a hub whose `ready` names `frame_acks`. True: the client sends a `browser_frame_ack` for each
   * `browser_frame` it gets, and the hub sends the next ones only as the earlier are acked. Absent: frames go
   * as fast as the socket takes them.
   */
  acks?: boolean;
  /**
   * Sent only to a hub whose `ready` names `frame_acks`, with `acks`. The most frames a second the client
   * draws: the hub sends no more, always the newest, and the last of a burst once its gap is up.
   */
  fps?: number;
  /**
   * Sent only to a hub whose `ready` names `browser_rtc`. The client's peer (`browser_rtc`) whose `frames` channel
   * carries this watch's frames now, so the hub sends none on the socket. Absent: they come on the socket.
   */
  rtc?: string;
  session?: BrowserSessionId;
  t: "browser_watch";
  /**
   * Sent only to a hub whose `ready` names `h264_frames`. True: the client decodes H.264, and the node may send
   * the session's frames as `h264B64` (a JPEG first).
   */
  video?: boolean;
} | {
  seq: number;
  t: "browser_frame_ack";
} | {
  input: BrowserInput;
  session: BrowserSessionId;
  t: "browser_input";
} | {
  /**
   * An SDP offer with its ICE candidates gathered, for the session's node to answer: frames, then input, go
   * peer to peer while it holds. Absent: the peer closes.
   */
  offer?: string;
  /** The client's own id for the peer, which the answer and a close name. */
  peer: string;
  session: BrowserSessionId;
  t: "browser_rtc";
} | {
  on: boolean;
  t: "screen_thumbs";
};

/** A `call` failed, or (without `id`) the session did. */
export type AppError = {
  code: ErrorCode;
  fix?: string;
  /** Present when this answers a `call`. */
  id?: string;
  message: string;
  /**
   * Which refusal it is, for the app to act on rather than match the words (`McpToolError.reason`). Absent for
   * most, and from an older hub.
   */
  reason?: ErrorReason;
};

/**
 * One error a fleetd app caught (the phone's: a screen's drawing failed, or the JavaScript threw where nothing caught
 * it; the desktop's and the web's the same way), as `app_error_report` takes it: where and on which build, never what
 * the person sees or types. The app keeps the words of a message short and drops quoted text from them.
 */
export type AppErrorReport = {
  /** When it happened, on the phone's clock. */
  at: Timestamp;
  /** The app's build number (CFBundleVersion, versionCode). */
  build: string;
  /** The phone's model identifier ("iPhone19,4"). */
  device?: string;
  /** Nothing caught it: the app ended (sent when it next starts). */
  fatal: boolean;
  message: string;
  /** The phone's system version. */
  os?: string;
  platform: AppErrorPlatform;
  /** The route on top, or the screen whose drawing failed. */
  screen?: string;
  /** The JavaScript stack, then the components' (a screen's drawing). */
  stack: string;
  /** The over-the-air update it ran, or "embedded" for the build's own. */
  update?: string;
  /** Two panes side by side (an iPhone Duo unfolded, an iPad) rather than one. */
  wide: boolean;
  /** The window's size in points, "<width>x<height>". */
  window: string;
};

/**
 * Which app sent an error: the phone's (ios, android), the desktop app's on its system (mac, linux, windows), or the web
 * app's.
 */
export type AppErrorPlatform = "ios" | "android" | "mac" | "linux" | "windows" | "web";

export type AppErrorReportInput = {
  errors: AppErrorReport[];
};

export type AppErrorReportOutput = {
  /** How many went into the workspace's log. */
  kept: number;
};

/** The app a device runs: the phone app's ("ios", "android") or the desktop app's ("mac", "linux", "windows"). */
export type AppBuildPlatform = "ios" | "android" | "mac" | "linux" | "windows";

/**
 * The app a device runs, as it says each time it links to the workspace (`app_build_report`), so the person, the lead
 * and agents can tell which build and update it has, and whether it still takes updates. The desktop app says it again
 * once its windows run a renderer hot update.
 */
export type AppBuild = {
  /** The build number (CFBundleVersion, versionCode); the desktop app's whole version, its build metadata too. */
  build: string;
  /** The update channel it asks for ("edge" for TestFlight, "stable" for the App Store). */
  channel?: string;
  /**
   * The newest runtime version fleetd.sh serves updates for on its channel, when it isn't this build's: over-the-air
   * updates reach only the runtime they were made for, so this build takes no more until a newer build is installed.
   */
  newestRuntime?: string;
  platform: AppBuildPlatform;
  /** When the workspace heard it; set by the workspace, never sent. */
  reportedAt?: Timestamp;
  /** The native runtime version (fingerprint) of the build, which an over-the-air update must match. */
  runtime?: string;
  /** The over-the-air update it runs (the desktop app's: its renderer hot update's version), or "embedded" for the build's own. */
  update?: string;
  /** The app's version ("0.9.198"). */
  version: string;
};

export type AppBuildReportInput = {
  app: AppBuild;
};

export type AppBuildReportOutput = {
  /** Whether it differs from what the workspace last kept for this device. */
  changed: boolean;
};

/**
 * `app.presence`: the app was focused on a project's screen (the event's machine and project) with input in the
 * last 60 s, for one interval. Only that: never keystrokes or content. At most one per minute per key.
 */
export type AppPresenceData = {
  /** The human key's name. */
  by?: string;
  /** Epoch milliseconds on the hub clock. */
  fromMs: number;
  toMs: number;
};

/** Only on an eligible fleetd cloud connection. Both IDs are random, issued solely for analytics. */
export type AppAnalytics = {
  host: "https://eu.i.posthog.com";
  token: string;
  distinctId: string;
  workspaceId: string;
  internal?: boolean;
  test?: boolean;
};

export type AppServerMessage = {
  analytics?: AppAnalytics;
  /** The newer client messages it reads ([`APP_FEATURES`]). Absent from older hubs: send them none. */
  features?: string[];
  /**
   * The person the key belongs to, whose messages this link sends (chat_send's `by`). Absent for an agent key, and from
   * older hubs.
   */
  me?: PersonId;
  protocol: number;
  t: "ready";
  /** The hub's fleetd version, as hub_info reports it. Absent from older hubs. */
  version?: string;
} | FleetStatus & {
  t: "snapshot";
} | HubEvent & {
  t: "event";
} | {
  id: string;
  output: unknown;
  t: "result";
} | AppError & {
  t: "error";
} | LiveFrame & {
  t: "live";
} | ChatDelta & {
  t: "chat_delta";
} | BrowserFrame & {
  t: "browser_frame";
} | ScreenThumb & {
  t: "screen_thumb";
} | {
  /** The node's SDP answer, its ICE candidates gathered. */
  answer?: string;
  /** Why there is no peer (a node too old, a refusal, a closed one): the screen stays on the socket. */
  error?: string;
  peer: string;
  session: BrowserSessionId;
  t: "browser_rtc";
} | {
  machineId: MachineId;
  sessionId: BrowserSessionId;
  t: "browser_waiting";
};

export type ApprovalAnswerInput = {
  /** Required to approve a command in a linked agent's folder. */
  confirmationId?: string;
  decision: ApprovalDecision;
  /** A denial's reason, passed to the lead. */
  message?: string;
  requestId: ChatRequestId;
};

export type ApprovalAnswerOutput = {
  next?: string;
  request: HumanRequest;
  truncated?: boolean;
};

/** The human's answer to a `command_approval`. */
export type ApprovalDecision = "approve" | "deny";

/**
 * How a project's risky actions are approved (W239, D263): its sends, replies, shares and invites through an
 * integration, and a site it opens on its own for the first time. Whatever the mode, moving money, trading and
 * placing orders are refused, and so is a credential in outgoing content.
 */
export type ApprovalMode = "ask" | "checker" | "yolo";

export type KnownArtifactFormat = "md" | "html";
/** KnownArtifactFormat, or a value from a newer hub. */
export type ArtifactFormat = KnownArtifactFormat | (string & {});

export type ArtifactGetInput = {
  name: ArtifactName;
  projectRef: ProjectRef;
  version?: number;
};

export type ArtifactGetOutput = {
  /** The version read. */
  artifact: ArtifactVersion;
  content: string;
  name: ArtifactName;
  next?: string;
  truncated?: boolean;
  /** Newest first. */
  versions: ArtifactVersion[];
};

/** Lowercase letters, digits and single hyphens, at most 64 characters */
export type ArtifactName = string;

/** A chat line's artifact: one was published (`artifact_publish`). The app shows it as a card that opens it. */
export type ArtifactPublished = {
  by: string;
  format: ArtifactFormat;
  name: ArtifactName;
  title: string;
  version: number;
};

/** One artifact as the tab lists it: its name and its newest version. */
export type ArtifactSummary = {
  name: ArtifactName;
  newest: ArtifactVersion;
};

/** One kept version of an artifact, without its content. */
export type ArtifactVersion = {
  at: Timestamp;
  /** Who published it: the lead, a task's title, or a project's name. */
  by: string;
  /** Its content's size in bytes. */
  bytes: number;
  format: ArtifactFormat;
  title: string;
  /** 1 for its first, one more for each publish after. */
  version: number;
};

export type ArtifactsListInput = {
  projectRef: ProjectRef;
};

export type ArtifactsListOutput = {
  artifacts: ArtifactSummary[];
  /** Newest first. */
  files: ChatFile[];
  next?: string;
  truncated?: boolean;
};

/**
 * A question for the human, as buttons: Approve and Deny without `options`, one of `options` with them. The
 * answer is the human's chat reply (`chat_send` with the button's label as its text), so only the human answers
 * it; an agent's message never does. A command that needs approval still goes through `gated_run`.
 */
export type AskBlock = {
  /**
   * A service fleetd connects: the card has its Connect button instead of choices. Once a person connects it
   * the card says so and the lead is woken; no answer is sent.
   */
  connect?: "github" | "google" | "notion" | "paper" | "context" | "treg";
  /** The question is about something that went wrong. */
  failed?: true;
  options?: string[];
  /** The order the question is about, by its id: the hub checks it is this bot's and shows its title. */
  order?: string;
  question: string;
  /** With `connect: "github"`, the repository the bot waits for: the card is done once GitHub reaches it. */
  repo?: GitHubRepo;
};

export type AskHandle = string;

/**
 * An agent message one bot's lead texted another's (`project_message`). The receiver's copy has `by` as the bot that
 * sent it; the sender's own copy names the bot it went to in `to`. Never the person's word.
 */
export type LeadText = {
  /** The message's handle, which a reply answers. */
  handle: AskHandle;
  /** The handle it answers. Absent: it starts an exchange. */
  reply?: AskHandle;
  /** The sender's copy: the bot it went to. */
  to?: string;
};

/** An image, clip or file already uploaded to the hub: its bytes come from `attachment_get`. */
export type AttachmentBlock = {
  attachmentId: AttachmentId;
  bytes?: number;
  caption?: string;
  /**
   * The picture's height in pixels, upright, when the file is an image whose header read: the app keeps its box before
   * its preview has come. Absent otherwise.
   */
  height?: number;
  mime?: AttachmentMime;
  /**
   * The file's name, type and size, filled in by the hub from the file itself when the message is final, so a
   * client shows its card without reading it; whatever the lead wrote there is replaced.
   */
  name?: string;
  /** The picture's width in pixels, upright, as `height`. */
  width?: number;
};

export type AttachmentGetInput = {
  attachmentId: AttachmentId;
  length?: number;
  /**
   * A png, jpeg or webp image larger than this many pixels a side comes shrunk to fit, as a JPEG (a PNG where it is
   * clear), when that is smaller than the file: `preview` says so. Anything else comes as itself.
   */
  maxSide?: number;
  /** The piece of the file from this byte, at most `length` (absent: ATTACHMENT_PART_BYTES); ignored with maxSide. */
  offset?: number;
  projectRef: ProjectRef;
};

export type AttachmentGetOutput = {
  attachmentId: AttachmentId;
  /** The file's size, whatever dataB64 holds. */
  bytes: number;
  /** Standard base64: the file, its piece from `offset`, or its preview. */
  dataB64: string;
  mime: AttachmentMime;
  name: string;
  next?: string;
  /** Where dataB64 starts in the file, when it is a piece: the input's offset, echoed. */
  offset?: number;
  /** True when dataB64 is the image shrunk to maxSide, in `mime`'s type rather than the file's. */
  preview?: boolean;
  truncated?: boolean;
};

export type AttachmentId = string;

export type AttachmentLinkInput = {
  attachmentId: AttachmentId;
  projectRef: ProjectRef;
};

/**
 * `attachment_link`: where to fetch a file of the chat over plain HTTP, its bytes streamed with their length, rather than
 * as base64 pieces over the socket. Read as `attachment_get` is; an older hub or cloud doesn't know it, and the app
 * then reads the file with attachment_get.
 */
export type AttachmentLinkOutput = {
  attachmentId: AttachmentId;
  /** The file's size: the GET's Content-Length. */
  bytes: number;
  /** When `url` stops working, epoch ms: a few minutes from now. */
  expiresAtMs: number;
  mime: AttachmentMime;
  name: string;
  next?: string;
  truncated?: boolean;
  /**
   * A GET that needs no header, the way in carried in the URL: it answers 200 with the file and its Content-Length, or
   * 206 for a `Range: bytes=<from>-`, so a cut download goes on from where it stopped. An absolute URL (the cloud's
   * storage), or one relative to the workspace's /app address (a hub's `files/<token>`).
   */
  url: string;
};

export type AttachmentRemoveInput = {
  attachmentId: AttachmentId;
  projectRef: ProjectRef;
};

/** `attachment_remove`: a person took a file out of a bot, with its earlier versions. */
export type AttachmentRemoveOutput = {
  name: string;
  next?: string;
  ok: true;
  /** How many versions went: 1 for a file that had one. */
  removed: number;
  truncated?: boolean;
};

/**
 * A file's type, as the hub keeps attachments: images, PDF, text and CSV, Office documents and zip archives. The hub
 * checks a file's bytes against its type ([`AttachmentMime::fits`]) before it keeps it.
 */
export type KnownAttachmentMime =
  | "image/png"
  | "image/jpeg"
  | "image/webp"
  | "image/gif"
  | "text/plain"
  | "application/pdf"
  | "text/csv"
  | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  | "application/vnd.openxmlformats-officedocument.presentationml.presentation"
  | "application/zip";
/** KnownAttachmentMime, or a value from a newer hub. */
export type AttachmentMime = KnownAttachmentMime | (string & {});

export type AttachmentPartInput = {
  /** Who picked the file, as chat_send's `by`: every piece and the put carry it. */
  by?: PersonId;
  /** Standard base64. */
  dataB64: string;
  /** With uploadId: the bytes sent so far, which must match the hub's count. */
  offset?: number;
  uploadId?: UploadId;
};

export type AttachmentPartOutput = {
  /** Received so far. */
  bytes: number;
  next?: string;
  truncated?: boolean;
  uploadId: UploadId;
};

export type AttachmentPutInput = {
  /** Who picked the file, as chat_send's `by`: every piece and the put carry it. */
  by?: PersonId;
  /** Standard base64: the whole file, or with uploadId its last piece. At most 25 MiB decoded, all pieces together. */
  dataB64: string;
  mime: AttachmentMime;
  name: string;
  /** The pieces sent with attachment_part, which come before dataB64. */
  uploadId?: UploadId;
};

export type AttachmentPutOutput = {
  attachmentId: AttachmentId;
  bytes: number;
  next?: string;
  sha256: string;
  truncated?: boolean;
};

/** A file on a message: what the app shows without fetching it. Its bytes come from `attachment_get`. */
export type AttachmentRef = {
  attachmentId: AttachmentId;
  bytes: number;
  /**
   * The picture's height in pixels, upright, when the file is an image whose header read: the app keeps its box before
   * its preview has come. Absent otherwise.
   */
  height?: number;
  mime: AttachmentMime;
  name: string;
  /** The picture's width in pixels, upright, as `height`. */
  width?: number;
};

/**
 * Whether an event needs the human now, set by the hub when it emits the event. "loud": notify, but hold it through
 * quiet hours; "urgent": notify even during quiet hours (money and irreversible). Absent: the inbox and the digest
 * are enough.
 */
export type Attention = "loud" | "urgent";

/** Who did what an audit row records, by name as it was then. */
export type AuditActor = {
  kind: AuditActorKind;
  /** A person's name; for an agent, whose work it was ("Olive's agent"); for the workspace, what acted ("fleetd"). */
  name: string;
  /** The person, or the person whose work an agent did. Absent for the workspace itself and fleetd staff. */
  personId?: PersonId;
};

/** `person`: from their own device. `agent`: an agent's key. `workspace`: the workspace itself (the merge train, a schedule). `staff`: fleetd's own staff, on the cloud. */
export type AuditActorKind = "person" | "agent" | "workspace" | "staff";

/** The bot an audit row is about, by its name then. */
export type AuditBot = {
  machineId?: MachineId;
  name: string;
  projectId: ProjectId;
};

/** One row of the workspace's audit log (`audit_list`). Never a value or chat content. */
export type AuditEvent = {
  actor: AuditActor;
  at: Timestamp;
  bot?: AuditBot;
  kind: AuditKind;
  n: number;
  outcome: AuditOutcome;
  /** One plain line: what happened, by name. */
  summary: string;
  /** What it acted on, by name: a person, a vault item's label, a PR ("#123"), a setting. */
  target?: string;
};

/**
 * What an audit row records, `<group>.<verb>`; the group before the dot is what `audit_list`'s `kind` also takes. The
 * cloud adds its own (signin, sso.*, billing.*, spend.limit, staff.download).
 */
export type KnownAuditKind =
  | "person.joined"
  | "person.left"
  | "person.removed"
  | "person.role"
  | "invite.created"
  | "invite.revoked"
  | "device.added"
  | "device.revoked"
  | "bot.settings"
  | "bot.erased"
  | "bot.stopped"
  | "bot.read"
  | "vault.created"
  | "vault.changed"
  | "vault.deleted"
  | "vault.revealed"
  | "vault.refused"
  | "vault.filled"
  | "approval.answered"
  | "pr.merged"
  | "workspace.settings"
  | "connection.added"
  | "connection.removed"
  | "share_link.create"
  | "share_link.open"
  | "share_link.renew"
  | "share_link.revoke"
  | "share_link.switch";
/** KnownAuditKind, or a value from a newer workspace or the cloud: its summary says what it was. */
export type AuditKind = KnownAuditKind | (string & {});

export type AuditListInput = {
  /** Rows before this one (its `n`), for the next page. */
  before?: number;
  /** One kind (`vault.revealed`), or a group: `vault` is every `vault.*`. */
  kind?: string;
  /** At most; default 100. */
  limit?: number;
  /** What this person did, or an agent did for them. */
  personId?: PersonId;
  /** What was done on this bot. */
  projectId?: ProjectId;
  /** From this time on. */
  since?: Timestamp;
  /** Before this time. */
  until?: Timestamp;
};

export type AuditListOutput = {
  /** Newest first. */
  events: AuditEvent[];
  /** More rows before the last one. */
  more: boolean;
  next?: string;
  truncated?: boolean;
};

/** `refused`: the workspace said no (a member's change of an admin's setting, a fill on the wrong site). */
export type AuditOutcome = "ok" | "refused" | "failed";

/** One risky action a project ran without asking its person, as its settings' log shows it. */
export type AutoApproved = {
  at: Timestamp;
  by: AutoApprovedBy;
  /** The quiet line in the project's chat that told the person; absent in YOLO, which posts none. */
  messageId?: ChatMessageId;
  /** The checker's reason; absent in YOLO. */
  reason?: string;
  /** The tool the project's session asked for: `mcp__mail__send_message`, `WebFetch`. */
  tool: string;
  /** What it did, in one line: "Send on mail to sam@example.com", "Open example.org". */
  what: string;
};

/** What let an action run without asking the person. */
export type AutoApprovedBy = "checker" | "yolo";

export type KnownAutoUpdateResult = "done" | "partial" | "failed";
/** KnownAutoUpdateResult, or a value from a newer hub. */
export type AutoUpdateResult = KnownAutoUpdateResult | (string & {});

export type Automation = {
  /**
   * The person who made it, or asked the lead for it: the orders it opens are theirs and run on their accounts. Absent
   * for one made before it was recorded, whose orders run on the workspace's.
   */
  askedBy?: PersonRef;
  automationId: AutomationId;
  /**
   * Whether the person stands behind its prompt: they made or edited it in the app, or approved it on the card
   * `automation_confirm` shows them ("Let it run on its own"). A project's approval checker then takes the prompt as
   * their own word on its runs. Only the person sets it; a lead's change to its prompt or schedule unsets it.
   */
  confirmed?: boolean;
  createdAt: Timestamp;
  /** Who made it: a keyId, "human" or "lead:<machineId>/<projectId>". */
  createdBy: string;
  /** A one-time schedule that has run: when. It starts nothing more by itself; Run now still runs it. */
  doneAt?: Timestamp;
  lastRun?: AutomationRun;
  /** The newest mail it has handled. */
  lastMail?: AutomationLastMail;
  /**
   * New mail starts it: a reader with no tools looks at each mail first, and only one that needs the person opens an
   * order, which saves drafts and never sends. It has no schedule, webhook or watch beside it.
   */
  mail?: AutomationMail;
  name: string;
  /** The schedule's next run; absent while paused, without a schedule, or once a one-time schedule has run. */
  nextRunAt?: Timestamp;
  /** What its row says beside the rest: that it stopped by itself and why, or that so much mail comes that it reports once an hour. */
  note?: string;
  /** A paused automation's schedule and webhook start nothing; Run now still runs it. */
  paused: boolean;
  projectRef: ProjectRef;
  prompt: string;
  /** Absent: no schedule. */
  schedule?: AutomationSchedule;
  updatedAt: Timestamp;
  /**
   * A watcher: its runs are a read-only look at one thing about the bot's software, in no order, that says one line in
   * the chat only when something is off. Its prompt is what it watches; the hub keeps its schedule to `every`.
   */
  watch?: AutomationWatch;
  /** A watcher's runs over the last 24 hours: how many, how many spoke up, and what they cost. */
  lastDay?: AutomationUsage;
  /** Whether it has a webhook URL. The URL holds a secret, shown once when it is made or rotated. */
  webhook: boolean;
};

export type AutomationCreateInput = {
  clientRequestId: string;
  /** Start it on new mail, and on nothing else: no schedule, webhook or watch goes with it. */
  mail?: AutomationMail;
  name: string;
  projectRef: ProjectRef;
  prompt: string;
  schedule?: AutomationSchedule;
  /** Make it a watcher: the hub sets its schedule from `every` (any `schedule` given is ignored), and it has no webhook. */
  watch?: AutomationWatch;
  /** Give it a webhook URL. */
  webhook?: boolean;
};

export type AutomationCreateOutput = {
  automation: Automation;
  next?: string;
  truncated?: boolean;
  /** Shown once: POST to it to start a run with the body as context. */
  webhookUrl?: string;
};

export type AutomationDeleteInput = {
  automationId: AutomationId;
};

export type AutomationDeleteOutput = {
  next?: string;
  ok: true;
  truncated?: boolean;
};

export type AutomationId = string;

/** The newest mail an automation has handled. */
export type AutomationLastMail = {
  at: Timestamp;
  from: string;
  subject: string;
};

export type AutomationListInput = {
  projectRef: ProjectRef;
};

export type AutomationListOutput = {
  automations: Automation[];
  /** The Google accounts this bot can hear new mail of now, none when it has none; absent from older hubs. */
  mailAccounts?: MailAccount[];
  /** The nightly memory refresh, listed with them as a built-in row; absent from older hubs. */
  memoryRefresh?: MemoryRefreshJob;
  next?: string;
  truncated?: boolean;
  /** The watcher presets this bot can have now (`deploys` only when its GitHub repo has deployments); absent from older hubs. */
  watchable?: WatchKind[];
};

/** Which new mail starts an automation. With neither `from` nor `search` it is the primary inbox; the two exclude each other. */
export type AutomationMail = {
  /** The bot's Google connection by name (google, google-2). Leave out when the bot has one; the hub fills it in. */
  account?: string;
  /** Only mail from these: addresses (anna@example.com) or whole domains (example.com). */
  from?: string[];
  /** Only mail a Gmail search finds, such as label:invoices. */
  search?: string;
};

export type AutomationPauseInput = {
  automationId: AutomationId;
  paused: boolean;
};

export type AutomationPauseOutput = {
  automation: Automation;
  next?: string;
  truncated?: boolean;
};

export type AutomationRotateInput = {
  automationId: AutomationId;
};

export type AutomationRotateOutput = {
  automation: Automation;
  next?: string;
  truncated?: boolean;
  webhookUrl: string;
};

export type AutomationRun = {
  at: Timestamp;
  automationId: AutomationId;
  /** Who pressed Run now: a keyId, "human" or "lead:<machineId>/<projectId>". */
  by?: string;
  /** A watcher's run: what it cost, in US dollars, as its runner reported it. */
  costUsd?: number;
  endedAt?: Timestamp;
  /** A scheduled run the hub was down for, run once on its return: by how many minutes. */
  lateMin?: number;
  /**
   * A mail run: the mails it read, together when they came together. One that found nothing for the person is done, with
   * no order and nothing said.
   */
  mails?: AutomationRunMail[];
  /** Its message in the bot's chat: the line a watcher posted, or the lead's first message for the run's order. */
  messageId?: ChatMessageId;
  /** A watcher's run on a model whose endpoint publishes no price: it has no `costUsd`. */
  noPrice?: true;
  /** A webhook run: the size of the body it carried. The body itself is in automation_runs only. */
  payloadBytes?: number;
  runId: AutomationRunId;
  /** Its message's first line: what a watcher said when it spoke up, or how the lead's message for the run opens. */
  said?: string;
  /** A scheduled run: the time it was due. */
  scheduledAt?: Timestamp;
  state: AutomationRunState;
  trigger: AutomationTrigger;
  /** Why it was skipped or failed. */
  why?: string;
  /** The order it opened. */
  workstreamId?: WorkstreamId;
};

export type AutomationRunId = string;

export type AutomationRunInput = {
  automationId: AutomationId;
};

/** A mail a run was about. Its text is never kept. */
export type AutomationRunMail = {
  /** Why it needs the person, in the reader's words; absent when it doesn't. */
  finding?: string;
  from: string;
  /** Gmail's own id of the mail. */
  messageId: string;
  subject: string;
  threadId: string;
};

export type AutomationRunOutput = {
  next?: string;
  run: AutomationRun;
  truncated?: boolean;
};

export type KnownAutomationRunState = "running" | "done" | "stopped" | "skipped" | "queued" | "failed";
/** KnownAutomationRunState, or a value from a newer hub. */
export type AutomationRunState = KnownAutomationRunState | (string & {});

export type AutomationRunsInput = {
  automationId: AutomationId;
  limit: number;
};

export type AutomationRunsOutput = {
  next?: string;
  runs: AutomationRun[];
  truncated?: boolean;
};

/**
 * When it runs by itself, read in `tz`: `cron` again and again, or `at` once (a reminder, a follow-up). Exactly one of
 * the two; the hub parses them.
 */
export type AutomationSchedule = {
  /**
   * One time: a date and time on `tz`'s wall clock, such as 2026-11-03T18:00. One with Z or an offset names that
   * instant, and the hub keeps it as `tz`'s wall clock. It runs once, then the automation is done (`doneAt`).
   */
  at?: string;
  /** Standard 5-field cron (or @daily, @hourly…). */
  cron?: string;
  tz: TimeZone;
};

/** What started a run. */
export type KnownAutomationTrigger = "schedule" | "webhook" | "mail" | "manual";
/** KnownAutomationTrigger, or a value from a newer hub. */
export type AutomationTrigger = KnownAutomationTrigger | (string & {});

export type AutomationUpdateInput = {
  automationId: AutomationId;
  /** Which mail it hears about now, whole; only for one that new mail starts. */
  mail?: AutomationMail;
  name?: string;
  prompt?: string;
  /** true: take its schedule off. */
  removeSchedule?: boolean;
  schedule?: AutomationSchedule;
  /** A watcher's new frequency or profile; its kind stays. */
  watch?: AutomationWatch;
  /** true adds a webhook URL (kept if it has one); false removes it. */
  webhook?: boolean;
};

export type AutomationUpdateOutput = {
  automation: Automation;
  next?: string;
  truncated?: boolean;
  /** Only when this update made its webhook URL. */
  webhookUrl?: string;
};

/** A watcher's runs over a stretch: how many ran, how many spoke up, and their cost in US dollars. */
export type AutomationUsage = {
  costUsd: number;
  /** Some of the runs have no price, and are left out of `costUsd`. */
  noPrice?: true;
  runs: number;
  spoke: number;
};

/** What a watcher watches and how often; its runs use `profile`, or the bot's default. */
export type AutomationWatch = {
  every: WatchEvery;
  kind: WatchKind;
  profile?: ProfileName;
};

/** The square of a picture to keep, in its pixels as it shows (EXIF orientation applied): its top-left corner and side. */
export type AvatarCrop = {
  size: number;
  x: number;
  y: number;
};

export type BaseError = {
  kind: BaseErrorKind;
  /** git's first line, e.g. "fatal: Authentication failed for 'https://github.com/a/b.git/'"; "offline". */
  message: string;
};

/** Why a worktree's base may be behind its remote's default branch. */
export type BaseErrorKind = "offline" | "auth" | "no_access" | "no_ssh" | "no_default_branch" | "no_remote" | "failed";

/** The colors a bot comes in (shared/bot.ts BOT_PAINT), in a picker's order, grey its default. */
export type KnownBotColor = "mono" | "brown" | "red" | "orange" | "amber" | "green" | "teal" | "blue" | "purple" | "pink" | "grey";
/** KnownBotColor, or a value from a newer hub. */
export type BotColor = KnownBotColor | (string & {});
/** The palette's earlier names (before W774), still taken and kept as they are, each worn as the color it became. */
export const BOT_COLORS_WERE: { readonly [was: string]: KnownBotColor | undefined } = { slate: "grey", lilac: "purple", coral: "red", sage: "green" };
/** The colors in a picker's order (shared/bot.ts BOT_PAINT paints them). */
export const BOT_COLORS: readonly KnownBotColor[] = ["mono", "brown", "red", "orange", "amber", "green", "teal", "blue", "purple", "pink", "grey"];

/** The bodies a bot comes in (shared/bot.ts BOT_BODIES), in a picker's order, pebble its default. */
export type KnownBotShape = "pebble" | "ghost" | "kitty" | "bunny" | "toast";
/** KnownBotShape, or a value from a newer hub. */
export type BotShape = KnownBotShape | (string & {});
export const BOT_SHAPES: readonly KnownBotShape[] = ["pebble", "ghost", "kitty", "bunny", "toast"];

/** A new bot's look, from its id, so a list of new bots looks varied: FNV-1a (32 bits) of the id's UTF-8 bytes picks its
 * shape, and what's left of it its color. The hub and the cloud store it when they make the bot. */
export const botLookOf = (projectId: string): { shape: KnownBotShape; color: KnownBotColor } => {
  let h = 2166136261;
  for (const b of new TextEncoder().encode(projectId)) h = Math.imul(h ^ b, 16777619) >>> 0;
  return { shape: BOT_SHAPES[h % BOT_SHAPES.length] ?? "pebble", color: BOT_COLORS[Math.floor(h / BOT_SHAPES.length) % BOT_COLORS.length] ?? "grey" };
};

export type BoxPublicKey = string;

/** The one action that fixes why a bot is blocked, for the button beside its reason. */
export type KnownBlockedFix = "connect_model" | "switch_on_model" | "connect_github" | "open_machine" | "resume" | "billing";
/** KnownBlockedFix, or a value from a newer hub. */
export type BlockedFix = KnownBlockedFix | (string & {});

export type BreakerState = "closed" | "open";

export type Brief = {
  constraints: string[];
  /** At least one. */
  doneWhen: string[];
  goal: string;
  /**
   * The lead judged it an urgent incident: its one owner (the order's lead) carries the original report through a
   * proven recovery. Set, its order closes only with `recovered` or `blocker`, and a step stalled 5 minutes, or one the
   * same failure recurred on, wakes the lead.
   */
  incident?: Incident;
  pointers: string[];
  /**
   * What a user will try on screens before its PR merges, in the person's words: 3 to 6, at most 2 hidden. Only for an
   * order that changes what users see, in a bot that checks changes on screens (`proofByUse`).
   */
  steps?: UserStep[];
  why: string;
};

/** An urgent incident's original report and the action that proves it recovered. */
export type Incident = {
  /** The failing action as it was reported, in the reporter's words. */
  report: string;
  /** The concrete action its owner retries to prove recovery: the reported action itself, never a merge or a deploy. */
  retry: string;
};

/** How an incident order ended: what its retry showed succeeding, or what still blocks it. Exactly one of the two. */
export type IncidentRecovery = {
  at: Timestamp;
  blocker?: string;
  recovered?: string;
};

/**
 * One step a user takes on screens, with what they should see ("open Settings › AI, click Sign in on Claude, the row
 * shows Connected"). A hidden one stays in the hub: its order's agents, reviewers, PRs and repo never get it.
 */
export type UserStep = {
  /** Kept from its order's agents and reviewers; at most 2 a brief. */
  hidden?: boolean;
  text: string;
};

/**
 * One line of `actions.jsonl`: a tool call of the agent's that drove the browser (an `agent-browser` command, a
 * session tool), or a person's step (`takeover`, `handback`; their input is not logged key by key).
 */
export type BrowserAction = {
  /** The call's arguments, scrubbed. */
  args: unknown;
  at: Timestamp;
  durationMs: number;
  /** From the session's start: where the call is in the video. */
  offsetMs: number;
  ok: boolean;
  /** The start of the result's text, scrubbed. */
  result?: string;
  /** 1, 2, ... in the order the calls started. */
  seq: number;
  /**
   * The element the step clicked or typed into, as the node saw it just before; absent for a step that did
   * neither.
   */
  target?: StepTarget;
  /**
   * `agent-browser` for a command (its words in `args.command`), or fleetd's step (`session_start`,
   * `fill_credential`, `takeover`, ...).
   */
  tool: string;
  /** The page after it, when the node could read it. */
  url?: string;
};

/**
 * Who drives a live session's browser. A person takes it over (human) and hands it back (handing_back, until the
 * agent's next tool call sees the page as the person left it, then agent). While it isn't the agent's, the agent's
 * browser tools answer that a person has control.
 */
export type KnownBrowserControl = "agent" | "human" | "handing_back";
/** KnownBrowserControl, or a value from a newer hub. */
export type BrowserControl = KnownBrowserControl | (string & {});

export type BrowserAskAgainInput = {
  sessionId: BrowserSessionId;
};

export type BrowserAskAgainOutput = {
  next?: string;
  session: BrowserSession;
  truncated?: boolean;
};

export type BrowserControlInput = {
  control: BrowserControlTo;
  sessionId: BrowserSessionId;
};

export type BrowserControlOutput = {
  next?: string;
  session: BrowserSession;
  truncated?: boolean;
};

/** A file a screen's browser downloaded, by its name in the session's `downloads`. */
export type BrowserDownloadSendInput = {
  name: string;
  sessionId: BrowserSessionId;
};

/** The file put in the project's chat, as a file card the lead's message holds. */
export type BrowserDownloadSendOutput = {
  attachmentId: AttachmentId;
  messageId: ChatMessageId;
  next?: string;
  truncated?: boolean;
};

/**
 * Who should drive a live session: `human` takes it over from the agent; `agent` hands it back, and the session is
 * `handing_back` until the agent's next command, which sees the page as the person left it.
 */
export type BrowserControlTo = "human" | "agent";

/**
 * One screencast frame of a live session, for the person watching. Ephemeral: the hub keeps only the newest per
 * session, and a slow link skips frames rather than queueing them.
 */
export type BrowserFrame = {
  control: BrowserControl;
  /**
   * H.264, one access unit in Annex B, base64: only to a `browser_watch` with `video`. A decoder starts at a `key`
   * frame; a JPEG or a gap before a frame means a keyframe comes next. Exactly one of this and `jpegB64`.
   */
  h264B64?: string;
  height: number;
  /** A JPEG, base64: every frame but an H.264 one. */
  jpegB64?: string;
  /** An H.264 keyframe. */
  key?: boolean;
  /**
   * The machine link it came on, set by the hub. A node that links again (restarted, or the next server that took a
   * team's screens over) counts `seq` from the start, so a frame on another link than the last one shown is shown
   * whatever its seq.
   */
  link?: number;
  /** 1, 2, ... per link; a frame older than one already shown on the same link is dropped. */
  seq: number;
  sessionId: BrowserSessionId;
  /** The page the frame shows, when the node knows it. */
  url?: string;
  /** The second's measures, on at most one frame a second: the performance panel's. */
  perf?: ScreenPerf;
  /** The screen's size in pixels, which the picture is shown at (it may be smaller): `browser_input` coordinates are
   * in it. */
  width: number;
};

/** How a screen's frames are made: H.264 by x264 on the machine's CPU, by the machine's hardware (VideoToolbox), by
 * the Android emulator itself, or by a node that says no more (`h264`); or JPEG. */
export type KnownScreenEncoder = "x264" | "hardware" | "emulator" | "h264" | "jpeg";

export type ScreenEncoder = KnownScreenEncoder | (string & {});

/** What holds a screen's frame rate under its encoder's own most: what gets through to its viewers, the machine's
 * load, or the viewer's own drawing rate. */
export type ScreenCap = "link" | "busy" | "asked";

/**
 * A screen's measures over the second before its frame (the node's, node/screen/perf.ts), and its viewer's link's (the
 * sender's to that viewer). Only what was measured: a field absent wasn't.
 */
export type ScreenPerf = {
  /** Frames the screen has sent so far, this one (`seq`) the last: a viewer counts the frames made between two
   * measures against those it drew of the same run of numbers. */
  sent: number;
  seq: number;
  /** Frames the screen made in that second, and their bits a second. */
  madeFps: number;
  madeKbps: number;
  encoder: ScreenEncoder;
  /** The node's own encoder's time from a frame in to it out, median, ms (x264 only). */
  encodeMs?: number;
  /** The most frames a second the screen sends now, and what holds it under its encoder's own most: the viewers'
   * link, the machine's load, or the viewer's own drawing rate. */
  capFps?: number;
  capBy?: ScreenCap;
  /** The machine's cores, CPU busy over them and memory in use, percent; all absent where the node isn't on the
   * screen's machine. */
  cores?: number;
  cpuPct?: number;
  memPct?: number;
  link?: LinkPerf;
};

/** A viewer's link as its sender measures it from the viewer's acks (hub/browser/flow.ts AckFlow). */
export type LinkPerf = {
  /** The smallest time from a frame sent to its ack over the last 10 s: the link's round trip, ms. */
  rttMs: number;
  /** How long frames stand queued above that now, ms. */
  queueMs: number;
  /** What the link carried over the last second or so, kbit/s (absent until it has carried enough to tell). */
  kbps?: number;
  /** The budget the link holds the screen to, kbit/s; absent: it keeps up. */
  budgetKbps?: number;
  /** Frames not sent to this viewer in that second: the link had a queue, so it skipped to a newer picture. */
  skipped: number;
};

/**
 * A person's input to a session they have control of (`control` human). Coordinates are in the last frame's pixels;
 * the node scales them to the page.
 */
export type BrowserInput = {
  action: MouseAction;
  button?: MouseButton;
  /** 1 for a click, 2 for a double click. */
  clickCount?: number;
  deltaX?: number;
  deltaY?: number;
  kind: "mouse";
  modifiers?: number;
  x: number;
  y: number;
} | {
  action: KeyAction;
  code?: string;
  key: string;
  kind: "key";
  modifiers?: number;
  text?: string;
} | {
  kind: "text";
  text: string;
} | {
  kind: "navigate";
  url: string;
} | {
  kind: "back";
} | {
  kind: "forward";
} | {
  kind: "reload";
};

/** A stored file of a recording. */
export type BrowserRecordingEntry = {
  bytes: number;
  file: RecordingFile;
};

export type BrowserRecordingGetInput = {
  file: RecordingFile;
  offset?: number;
  sessionId: BrowserSessionId;
};

export type BrowserRecordingGetOutput = {
  /** The whole file's size. */
  bytes: number;
  /** At most RECORDING_PART_BYTES decoded; empty at the end. */
  dataB64: string;
  done: boolean;
  file: RecordingFile;
  mime: string;
  next?: string;
  offset: number;
  sessionId: BrowserSessionId;
  truncated?: boolean;
};

/**
 * How long the hub keeps recordings: each for `retentionDays`, and a project's together up to `maxGbPerProject`
 * (its oldest go first).
 */
export type BrowserRetention = {
  maxGbPerProject: number;
  retentionDays: number;
};

/**
 * How long the hub keeps recordings: each for `retentionDays`, and a project's together up to `maxGbPerProject`
 * (its oldest go first).
 */
export type BrowserRetentionSetInput = {
  maxGbPerProject: number;
  retentionDays: number;
};

export type BrowserRetentionSetOutput = {
  next?: string;
  retention: BrowserRetention;
  truncated?: boolean;
};

/** A file a screen's browser downloaded, as its machine keeps it: its name, its size and when it finished. */
export type ScreenDownload = {
  at: Timestamp;
  bytes: number;
  name: string;
};

/** When a screen's agent began its latest ask for the person to take it over, and why it asked last. */
export type BrowserAsk = {
  at: Timestamp;
  reason: string;
};

/** A screen that ended while its agent asked the person to take it over (BrowserSession `endedAsking`). */
export type BrowserEndedAsking = {
  /** When a person asked its agent to open a new screen and ask again; absent until one did. */
  askedAgain?: Timestamp;
  at: Timestamp;
};

/** One session as the hub keeps it. */
export type BrowserSession = {
  /** Light or dark, on a phone screen whose device has the setting (an iOS simulator's); absent where it can't. */
  appearance?: ScreenAppearance;
  /**
   * The person was asked to take it over (`request_takeover`): when this ask began, and why (the latest reason). Asking
   * again while it still asks keeps the time; a new ask, after the person took it and handed it back, starts it anew.
   * Kept for the screen's life, through a takeover and its end: while it asks, the chat shows its card where this ask
   * began. Absent while it never asked, and from older hubs.
   */
  asked?: BrowserAsk;
  /**
   * Its task finished while it is still open: when the hub ends it, unless the task is woken again first.
   * `browser_sessions` fills it in; absent while its task works, for a lead's or a person's, once it ended, and from
   * older hubs.
   */
  closesAt?: Timestamp;
  control: BrowserControl;
  /**
   * The device controls a phone screen takes (`screen_control`, an agent's `mac sim <control>`), only those its machine
   * checked work there. Absent on other screens and from older nodes.
   */
  controls?: ScreenControl[];
  /** How many logins the node filled from 1Password; never their values. */
  credentialsFilled?: number;
  /**
   * What its browser downloaded, newest last, while its machine keeps the files (a day after the screen ends):
   * `browser_download_send` puts one in the chat. Absent on other screens and from older nodes.
   */
  downloads?: ScreenDownload[];
  endedAt?: Timestamp;
  /**
   * It ended while its agent still asked the person to take it over, before anyone did: when it ended, and when a
   * person then asked its agent to open a new one and ask again (`browser_ask_again`). Absent otherwise and from older
   * hubs.
   */
  endedAsking?: BrowserEndedAsking;
  /** The recording's files on the hub; empty until it is recorded, and again once it expired. */
  files?: BrowserRecordingEntry[];
  /** A foldable's state now, one of `folds`. */
  fold?: string;
  /** A foldable's states, in the order a picker shows them ("folded", "open"); absent on any other device. */
  folds?: string[];
  kind?: SessionKind;
  /**
   * The machine it runs on: the one hosting it for an agent elsewhere (the agents' Mac, another machine's
   * emulator), else its project's. `browser_sessions` fills it in; absent from older hubs.
   */
  machineId?: MachineId;
  /**
   * Which device a phone screen is ("iPhone Duo", "iPhone 17 Pro"), as its machine says; absent on other screens
   * and from older nodes.
   */
  model?: string;
  /** Why a session is lost, or what its recording lacks ("no video: this machine has no ffmpeg"). */
  note?: string;
  /**
   * The person who opened it themselves (`screen_open`): a person's screen, theirs to drive from its start. Absent
   * for an agent's.
   */
  openedBy?: PersonRef;
  /**
   * Which way the phone is turned, as its machine last set it. A hint: the live frames' own size flips a moment after
   * it does.
   */
  orientation?: ScreenOrientation;
  /** A lend of a real iPhone (`mac phone start`): the Phone tab shows it, not Screens. */
  phone?: boolean;
  projectRef: ProjectRef;
  purpose: string;
  /**
   * True while it is live and its machine's node answers screen peers (`browser_rtc`): only then does an app offer
   * one. `browser_sessions` fills it in; absent otherwise and from older hubs.
   */
  rtc?: boolean;
  sessionId: BrowserSessionId;
  startedAt: Timestamp;
  state: BrowserSessionState;
  /**
   * Its latest step while it is live: the newest line of its action log, as its node's heartbeat last said
   * ([`ScreenStep`], every 15 s). `browser_sessions` fills it in; absent before the first step, once it ended, and
   * from older hubs.
   */
  step?: BrowserAction;
  /** What the agent said it needs a person for, while it waits for one (`request_takeover`). */
  takeoverReason?: string;
  /** The task whose agent opened it; absent for the project's lead. */
  taskId?: TaskId;
  /** A phone screen's text size now (Dynamic Type's: "large" is the default). */
  textSize?: string;
  /** The agent's session (its thread on the project's machine). */
  threadId: ThreadId;
};

/**
 * `browser.session`: a session started, changed hands, ended or its recording landed. The rest comes from
 * `browser_sessions`.
 */
export type BrowserSessionEventData = {
  control: BrowserControl;
  projectRef: ProjectRef;
  sessionId: BrowserSessionId;
  state: BrowserSessionState;
  taskId?: TaskId;
};

export type BrowserSessionId = string;

/**
 * Where a session is. live → uploading → recorded; lost when the node could not record or upload it; expired once
 * retention deleted its recording (its row stays).
 */
export type KnownBrowserSessionState = "live" | "uploading" | "recorded" | "lost" | "expired";
/** KnownBrowserSessionState, or a value from a newer hub. */
export type BrowserSessionState = KnownBrowserSessionState | (string & {});

/**
 * Where the workspace's browsers on fleetd's computers go out (fleetd cloud only): `off`, from the computers' own
 * addresses; `machine`, through one of the workspace's own machines while it is online, so sites see its home address;
 * `proxy`, through a proxy a workspace admin pasted. The person's own machines always browse from their own address.
 */
export type KnownBrowserEgressMode = "off" | "machine" | "proxy";
/** KnownBrowserEgressMode, or a value from a newer hub. */
export type BrowserEgressMode = KnownBrowserEgressMode | (string & {});

export type BrowserEgressGetInput = { [key: string]: unknown };

/** One of the workspace's machines the browsers can go out through: a person's own, which can serve as the way out. */
export type BrowserEgressMachine = {
  machineId: MachineId;
  name: string;
  online: boolean;
};

/** How a pasted proxy is spoken to. */
export type KnownBrowserEgressProxyScheme = "http" | "https" | "socks5";
/** KnownBrowserEgressProxyScheme, or a value from a newer hub. */
export type BrowserEgressProxyScheme = KnownBrowserEgressProxyScheme | (string & {});

/** A pasted proxy as the workspace shows it: never its user name or password. */
export type BrowserEgressProxy = {
  /** Its name or IP address; an IPv6 one bare, without brackets (shared/browserAddress.ts `proxyAddress` adds them). */
  host: string;
  port: number;
  scheme: BrowserEgressProxyScheme;
};

export type BrowserEgressSetInput = {
  /** `machine`: the machine the browsers go out through; it must be one of `machines`. */
  machineId?: MachineId;
  mode: BrowserEgressMode;
  /**
   * `proxy`: `crypto_box_seal(hubBoxKey, utf8 JSON {"url":"<scheme>://[user:password@]host:port"})`, base64. The
   * workspace keeps it sealed like a vault value; nothing shows or returns it.
   */
  proxySealed?: SealedSecret;
};

/** The workspace's choice for its browsers on fleetd's computers, and how it goes now. */
export type BrowserEgressState = {
  /** The address sites see now, read through the choice; absent when it couldn't be read (`problem` says why). */
  address?: string;
  /** When the choice was last made; absent before the first time. */
  changedAt?: Timestamp;
  /** Who made it, by name. */
  changedBy?: string;
  /** The workspace's own box key, to seal a pasted proxy to (as vault_status's). */
  hubBoxKey: BoxPublicKey;
  /** `machine`: the machine chosen. */
  machineId?: MachineId;
  machineName?: string;
  machineOnline?: boolean;
  /** The machines that can be chosen. */
  machines: BrowserEgressMachine[];
  mode: BrowserEgressMode;
  /** Why browsers can't go out now (the machine is offline, the proxy refused), in plain words: while it lasts, browser
   * sessions fail rather than go out from the computers' own address. */
  problem?: string;
  /** `proxy`: the proxy chosen, without its credentials. */
  proxy?: BrowserEgressProxy;
};

export type BrowserSessionsInput = {
  limit?: number;
  projectRef: ProjectRef;
  sessionId?: BrowserSessionId;
};

export type BrowserSessionsOutput = {
  next?: string;
  retention: BrowserRetention;
  sessions: BrowserSession[];
  truncated?: boolean;
  /** The caller's own waits for a slot to open a screen in this project (`screen_open` wait), oldest first. */
  waits?: ScreenWait[];
};

export type CapSetInput = {
  /** The fleet cap: agents running at once across every project. Needs an admin key. */
  cap?: number;
  /** A machine's max agents. Needs an admin key. */
  machine?: CapSetMachine;
  project?: CapSetProject;
};

export type CapSetMachine = {
  /** Drop the setting: the machine runs what it is measured to fit again. */
  auto?: boolean;
  machineId: MachineId;
  /** 1 up to the fleet cap: the most agents that run on the machine at once, in place of what it is measured to fit. */
  maxAgents?: number;
};

export type CapSetOutput = {
  next?: string;
  /** The agents `pauseExtras` paused. */
  paused?: TaskId[];
  slots: SlotState;
  truncated?: boolean;
};

export type CapSetProject = {
  /** Drop the project's own max: it follows the default again, its machine's cap within the fleet cap. */
  followDefault?: boolean;
  /** 1 up to the fleet cap: the project's own max, which no later fleet or machine cap changes. */
  maxAgents?: number;
  /**
   * Lowering: tell the agents above the new max to push their work in progress and wait; they resume when a slot
   * frees. Without it they finish their current work.
   */
  pauseExtras?: boolean;
  projectRef: ProjectRef;
};

export type KnownCardBrand = "visa" | "mastercard" | "amex" | "discover" | "diners" | "jcb" | "unionpay" | "other";
/** KnownCardBrand, or a value from a newer hub. */
export type CardBrand = KnownCardBrand | (string & {});

export type CardLast4 = string;

export type CardRef = string;

/** A card's sealed fields, also the plain JSON of a purchase claim's `sealedCard`. */
export type CardSecret = {
  cvc?: string;
  /** `01`-`12`. */
  month?: string;
  /** The name on the card. */
  name?: string;
  /** Digits only. */
  number?: string;
  /** Four digits: `2029`. */
  year?: string;
};

/** Which color a span gets in every view, and which breakdown row it adds to. */
export type Category = "model" | "tools" | "queue" | "machine" | "human" | "pipeline" | "idle";

export type CategoryMs = {
  cat: Category;
  /** The same total by kind, e.g. `change.ci`, `change.reviewing` and `change.queue` within pipeline. */
  kinds?: KindTotal[];
  ms: number;
};

export type CategoryTotal = {
  cat: Category;
  kinds: KindTotal[];
  /** Exclusive agent time. */
  ms: number;
  n: number;
};

export type Change = {
  /** The PRs that merge before it (`change_enqueue`'s `after`): it waits in line until each has merged. */
  after?: GitPrUrl[];
  /** The PR's head branch. */
  branch: string;
  /** Merged by a person on GitHub rather than by the train; set on merge. */
  byHand?: boolean;
  changeId: ChangeId;
  createdAt: Timestamp;
  headSha: CommitSha;
  /** The refusal fix, conflicting paths, or failing check names. */
  lastError?: string;
  /** The squash commit on the base; set on merge. */
  mergedSha?: CommitSha;
  /**
   * Where people merge its bot's PRs: the rule that decided who merges it, in words (every file matches docs, or
   * a file matches an always-a-person rule). Absent on a bot fleetd merges.
   */
  mergeRule?: string;
  /** A person pressed Merge on it in the app: the train merges that patch for them. New work on the PR waits for a person again. */
  mergeAsked?: { at: Timestamp; by: PersonRef; patchId: PatchId };
  patchId?: PatchId;
  /** 0-based index into its train's queue; absent when not queued. */
  position?: number;
  prNumber: number;
  prUrl: GitPrUrl;
  projectRef: ProjectRef;
  repo: GitRepo;
  reviews: ChangeReview[];
  state: ChangeState;
  /** The write task that opened it; absent when the lead enqueued a PR no task wrote. */
  taskId?: TaskId;
  updatedAt: Timestamp;
  /** Marked urgent by a lead or via the GitHub `urgent` label: jumps to the front and runs review alongside CI. */
  urgent?: boolean;
  workstreamId: WorkstreamId;
};

export type ChangeId = string;

/** One review verdict, valid for exactly this patch. A clean rebase that keeps the patch id keeps it valid. */
export type ChangeReview = {
  blocking: number;
  nonBlocking: number;
  patchId: PatchId;
  prHeadSha: CommitSha;
  taskId: TaskId;
};

export type ChangeState =
  | "queued"
  | "reviewing"
  | "ready"
  | "rebasing"
  | "ci"
  | "merging"
  | "merged"
  | "needs_rebase"
  | "ci_failed"
  | "refused"
  | "abandoned";

/** `change.state`: every train state change. */
export type ChangeStateData = {
  changeId: ChangeId;
  from: ChangeState;
  prNumber: number;
  /** Why it moved, when the train says: always set when a pass hands it back to `ready` (a bounce). */
  reason?: string;
  repo: GitRepo;
  to: ChangeState;
  workstreamId?: WorkstreamId;
};

/** `change.thread`: a comment, reply, resolve or reopen on a change's threads. */
export type ChangeThreadEventData = {
  action: "commented" | "replied" | "resolved" | "reopened";
  by?: ChangeWho;
  commentId?: string;
  prNumber: number;
  repo: GitRepo;
  threadId: string;
};

export type ChangesListInput = {
  limit?: number;
  projectRef?: ProjectRef;
  repo?: GitRepo;
  state?: ChangeState;
};

export type ChangesListOutput = {
  /** Newest first. */
  changes: Change[];
  next?: string;
  truncated?: boolean;
};

/** A line, bar or area chart: `x` labels along the bottom, one value per label in each series. */
export type ChartBlock = {
  chart: ChartType;
  series: ChartSeries[];
  title: string;
  /** The values' unit, e.g. "min", "%", "PRs". */
  unit?: string;
  x: string[];
};

export type ChartSeries = {
  name: string;
  /** One per `x` label, in order. */
  values: number[];
};

export type ChartType = "line" | "bar" | "area";

/**
 * The order a lead reply's run closed, as the hub stamped the reply when the run ended: the order's time (its start
 * to its close, without time its agents only waited to start) and the agents its lead started, and the run itself (from
 * the run before's end to its own), which the stamp opens.
 */
export type ChatClosed = {
  agents: number;
  ms: number;
  since: Timestamp;
  until: Timestamp;
  workstreamId: WorkstreamId;
};

export type KnownChatAuthor = "human" | "lead" | "agent" | "system";
/** KnownChatAuthor, or a value from a newer hub. */
export type ChatAuthor = KnownChatAuthor | (string & {});

/**
 * One block: `v`, the block schema's version (`BLOCK_VERSION`), and its kind's fields. A kind or version a client
 * doesn't know shows as the part's text.
 */
export type ChatBlock = (ChartBlock & {
  kind: "chart";
} | TableBlock & {
  kind: "table";
} | DiffBlock & {
  kind: "diff";
} | PrBlock & {
  kind: "pr";
} | AgentBlock & {
  kind: "agent";
} | ChecklistBlock & {
  kind: "checklist";
} | AttachmentBlock & {
  kind: "image";
} | AttachmentBlock & {
  kind: "clip";
} | AttachmentBlock & {
  kind: "file";
} | AskBlock & {
  kind: "ask";
} | PreviewBlock & {
  kind: "preview";
}) & {
  v: number;
};

/** Categorizes a `chat.activity` event for icon, tone and filtering in Activity. */
export type KnownChatActivityKind =
  | "memory"
  | "memory_refreshed"
  | "setup"
  | "skill"
  | "connection"
  | "lead"
  | "approval"
  | "automation"
  | "agent"
  | "worktree"
  | "train"
  | "vault"
  | "purchase"
  | "stop"
  | "billing"
  | "machine"
  | "repo"
  | "cap"
  | "info";
/** KnownChatActivityKind, or a value from a newer hub. */
export type ChatActivityKind = KnownChatActivityKind | (string & {});

/**
 * `chat.activity`: a system activity in a project's chat (memory change, setup change, connection, restart, stop, lead error)
 * shown transiently under the lead's bubble and kept in Activity. Always kept compact (under 2 KB).
 */
export type ChatActivityEventData = {
  /** Optional longer plain detail for Activity. */
  detail?: string;
  /** Ends the wait on the person's newest message (Stop, lead failed, unanswered). */
  endsWait?: true;
  kind?: ChatActivityKind;
  /** Short plain status shown transiently under the lead and as the Activity row heading. */
  label: string;
  /** Undoable memory change or refresh/tidy id, passed to `memory_undo`. */
  memoryId?: ChatMessageId;
  projectRef: ProjectRef;
  /** Undoable bot setup change id, passed to `project_setup_undo`. */
  setupId?: ChatMessageId;
  setupKind?: SetupChangeKind;
  /** Skill saved or installed, for linking in Activity. */
  skillName?: string;
  /** Set when the bot stopped for something only a person can end. */
  stop?: ModelStop;
  tone?: "quiet" | "warning" | "danger";
  /** Set when an earlier memory or setup change was undone, so Activity updates in place. */
  undone?: true;
};

/** Where a human message was written. */
export type KnownChatClient = "app" | "cli" | "share" | "shortcuts";
/** KnownChatClient, or a value from a newer hub. */
export type ChatClient = KnownChatClient | (string & {});

/** How a human message reached the lead. */
export type KnownChatDelivery = "turn" | "steer" | "now" | "queued";
/** KnownChatDelivery, or a value from a newer hub. */
export type ChatDelivery = KnownChatDelivery | (string & {});

/**
 * Streamed text of the subscribed chat's lead message `messageId`. `offset` is the message's text length before
 * `append`, in UTF-16 units: append when it equals the length the app holds, skip the frame when
 * `offset + append.length` is within it (already applied, e.g. after a `chat_history` read), and read the message
 * again otherwise (a gap). The `chat.message` event with `state: final` carries the full text.
 */
export type ChatDelta = {
  append: string;
  messageId: ChatMessageId;
  offset: number;
  projectRef: ProjectRef;
  seq: number;
};

/**
 * A file sent in the chat, as the Artifacts tab lists it beside the artifacts: one a person attached, or one its lead
 * or agents showed (`chat_file`). Its bytes come from `attachment_get`. One a bot corrected is listed once, by its
 * newest version.
 */
export type ChatFile = {
  /** When it was uploaded. */
  at: Timestamp;
  attachmentId: AttachmentId;
  bytes: number;
  mime: AttachmentMime;
  name: string;
  /** Every version, newest first (this one), when it has more than one. */
  versions?: ChatFileVersion[];
};

/** One version of a file, a file of its own by its id. */
export type ChatFileVersion = {
  at: Timestamp;
  attachmentId: AttachmentId;
  bytes: number;
  mime: AttachmentMime;
  name: string;
  /** 1 for the first, one more for each correction after. */
  version: number;
};

/** One question (`messageId` and `part`), or every one that waits on the caller up to `through`. Approvals and secrets stay. */
export type ChatAskDismissInput = {
  messageId?: ChatMessageId;
  part?: number;
  projectRef: ProjectRef;
  /** The newest message `seq` the person has: a question that came since stays. */
  through?: number;
};

export type ChatAskDismissOutput = {
  next?: string;
  ok: true;
  truncated?: boolean;
};

export type ChatFindInput = {
  author?: ChatAuthor;
  /** Older hits than this one: the last hit's id of the page before. */
  before?: ChatMessageId;
  /** What a hit holds: every one given. */
  has?: ChatFindHas[];
  limit?: number;
  personId?: PersonId;
  projectRef: ProjectRef;
  since?: Timestamp;
  until?: Timestamp;
  /** Words and "quoted phrases": a word matches the start of a word, in any case; a phrase its words in a row. Every one must match. */
  words?: string;
};

export type KnownChatFindHas = "link" | "image" | "file" | "pr" | "pinned";
/** KnownChatFindHas, or a value from a newer hub. */
export type ChatFindHas = KnownChatFindHas | (string & {});

/** One message holding every word, as a search shows it. */
export type ChatFindHit = {
  author: ChatAuthor;
  /** The name of the key that wrote it: a person's device for a human message, the agent for an agent's. */
  by?: string;
  createdAt: Timestamp;
  /** Where the words are in `text`: `[start, end)` in UTF-16 code units, sorted, not overlapping. */
  marks: [number, number][];
  messageId: ChatMessageId;
  /** The person who wrote it, when a person did. */
  person?: PersonRef;
  seq: number;
  /** One line of the message around its first hit: whitespace folded, at most 160 characters, `…` where cut. */
  text: string;
};

export type ChatFindOutput = {
  /** The first page only (no `before`): every hit of the query, counted up to a cap. */
  count?: number;
  /** More hits than `count`. */
  countMore?: true;
  /** Newest first. */
  hits: ChatFindHit[];
  /** The hub is still indexing older messages: hits cover the newer part of the chat. */
  indexing?: true;
  /** Older hits are left: call again with `before` the last hit's id. */
  more: boolean;
  next?: string;
  truncated?: boolean;
};

export type ChatHistoryInput = {
  after?: number;
  /** A page around this message: it, (limit - 1) / 2 messages before it and the rest after. Not with before or after. */
  around?: ChatMessageId;
  before?: number;
  limit?: number;
  projectRef: ProjectRef;
  waiting?: boolean;
};

export type ChatHistoryOutput = {
  messages: ChatMessage[];
  /** More messages after the last one of this page. */
  moreAfter: boolean;
  /** More messages before the first one of this page. */
  moreBefore: boolean;
  next?: string;
  state: ProjectChatState;
  truncated?: boolean;
};

/**
 * Where a history message came from, for messages from before the chat existed (a read model; nothing is moved or
 * destroyed). Absent on messages written in the chat.
 */
export type KnownChatHistorySource = "order" | "note" | "steer" | "lead_message" | "order_outcome" | "question";
/** KnownChatHistorySource, or a value from a newer hub. */
export type ChatHistorySource = KnownChatHistorySource | (string & {});

/** The two things a chat can't carry as plain text, shown inline in place of the message text. */
export type ChatItem = SecretRequestItem & {
  kind: "secret_request";
} | CommandApprovalItem & {
  kind: "command_approval";
};

/** A bot or teammate `@mentioned` in a person's chat message, with the name it had when sent. */
export type ChatMention =
  | {
      kind: "bot";
      machineId: MachineId;
      projectId: ProjectId;
      title: string;
    }
  | {
      kind: "person";
      name: string;
      personId: PersonId;
    };

/** One target a person `@mentioned` in `chat_send`: another bot of this workspace, or a teammate who can see this bot. */
export type ChatMentionInput =
  | {
      kind: "bot";
      machineId: MachineId;
      projectId: ProjectId;
    }
  | {
      kind: "person";
      personId: PersonId;
    };

/**
 * The other bot's chat a cross-bot `@mention` message or its reply came from: on the mentioned bot's copy of the
 * person's message (naming the chat where the person mentioned it), and on the origin chat's copy of the mentioned
 * lead's reply (naming the bot whose lead answered).
 */
export type ChatMentionOrigin = {
  machineId: MachineId;
  /** The source message's id in that other chat, so clicking opens it there. */
  messageId: ChatMessageId;
  projectId: ProjectId;
  /** That other bot's title when sent. */
  title: string;
};

/** A bot a person may `@mention` in a bot's chat. */
export type ChatMentionableBot = {
  /** Its picture's id, for `project_avatar_get`, when set. */
  avatar?: string;
  avatarColor?: BotColor;
  avatarShape?: BotShape;
  machineId: MachineId;
  projectId: ProjectId;
  title: string;
};

/** A teammate a person may `@mention` in a bot's chat: active on the workspace and able to see this bot. */
export type ChatMentionablePerson = {
  /** Their picture's id, for `person_avatar_get`, when set. */
  avatar?: string;
  name: string;
  personId: PersonId;
};

export type ChatMentionsInput = {
  projectRef: ProjectRef;
};

export type ChatMentionsOutput = {
  /** Other non-archived bots in this workspace the caller may write to, sorted by title. */
  bots: ChatMentionableBot[];
  next?: string;
  /** Active people on this workspace who can see this bot, sorted by name. */
  people: ChatMentionablePerson[];
  truncated?: boolean;
};

/**
 * `chat.mention`: a person `@mentioned` one or more teammates in a bot's chat. Carries `attention: "loud"` and the
 * mentioned people in `people` (excluding the writer), so their desktop apps notify them and their phones get a push
 * pointing straight to `messageId`.
 */
export type ChatMentionEventData = {
  /** Who mentioned them. */
  by?: PersonRef;
  /** The message in `projectRef`'s chat that mentioned them. */
  messageId: ChatMessageId;
  /** The mentioned teammates who can see this bot (excluding the writer). */
  people: PersonId[];
  projectRef: ProjectRef;
  seq: number;
  /** A short one-line excerpt of the message, for the notification body. */
  text: string;
};

export type ChatMessage = {
  chips?: ChatChip[];
  /**
   * The person's messages a final lead message answers: the ids (`[m12]`) its bubbles of words open with, each once, in
   * order; empty for one that names none (blocks alone, a check-in offer). It answers these alone. One naming none
   * answers, of the person's messages since the lead's last answer, the one its turn took in (not held, waiting behind
   * it or from an earlier turn); when it took several, none of them. Absent, it answers what the person last said.
   */
  addressed?: string[];
  /** A final lead message of one bubble (no `parts`): the person's message it answers (see `ChatAnswers`). */
  answers?: ChatAnswers;
  /**
   * A system line "Published …": a lead or task published an artifact (`artifact_publish`); the app shows a
   * card that opens it.
   */
  artifact?: ArtifactPublished;
  attachments?: AttachmentRef[];
  author: ChatAuthor;
  /** The name of the key that wrote it: a person's device for a human message, the agent for an agent's. */
  by?: string;
  /** A human message: where it was written. */
  client?: ChatClient;
  /** A human message: the `clientRequestId` its `chat_send` carried, for the app's optimistic copy. */
  clientRequestId?: string;
  /** A lead reply whose run closed an order: its stamp, "Done in 3m 10s · 3 agents", kept with it. */
  closed?: ChatClosed;
  createdAt: Timestamp;
  /** A human message: how it reached the lead. */
  delivery?: ChatDelivery;
  /**
   * A system line that ends the wait on the person's newest message: the lead ended its turn without replying to it, asked
   * once more and still silent, or the person stopped the lead.
   */
  endsWait?: true;
  /**
   * A lead message or inline item: the person it is for, whose needs-you and phone it reaches (the order's starter,
   * else the person the lead was answering; an item of an order nobody started, the hub's owner). Absent: nobody in
   * particular.
   */
  for?: PersonRef;
  /** From before the chat: where this history message came from. */
  history?: ChatHistorySource;
  /** A human message sent by answering in the inbox: an app with the inbox on shows the answer at its question. */
  inbox?: true;
  /**
   * A person's message sent with Send Now while the lead worked: their earlier messages the lead's running turn held
   * that no reply had answered yet, which that turn may have stopped on. Only a reply naming one answers it; one no reply
   * names when a later turn ends with the person answered is said once in the chat's activity and taken off.
   */
  interrupted?: string[];
  /**
   * Of the messages a Send Now pushed aside (`interrupted`), those no reply named, which the chat's activity said once
   * when it took them off: none of them waits on the lead any more.
   */
  interruptedSaid?: string[];
  item?: ChatItem;
  /** An agent message one bot's lead texted another's (`project_message`): never the person's word. */
  lead?: LeadText;
  /**
   * A system line "Memory refreshed: +a ~b −c": what the nightly memory refresh changed, each change undone on its
   * own or all together with `memory_undo`.
   */
  memoryRefreshed?: MemoryRefreshed;
  /** A cross-bot `@mention` copy or its mirrored reply: the other bot's chat and message it came from. */
  mentionFrom?: ChatMentionOrigin;
  /** A human message: the bots and teammates the person `@mentioned` as structured data. */
  mentions?: ChatMention[];
  messageId: ChatMessageId;
  /** The lead flagged it for the person's look (`nudge`). */
  nudge?: ChatNudge;
  /**
   * A final lead message of more than one bubble, or with a block or reply intent: its bubbles in order. Absent: `text` is one
   * bubble (and while a message streams).
   */
  parts?: ChatPart[];
  payerWait?: string;
  /** A human message: the person who wrote it. Absent from a hub before people. */
  person?: PersonRef;
  projectRef: ProjectRef;
  /** A system line "Remembered: …" or "Forgot: …": what the lead's `remember` or `forget` wrote, which `memory_undo` takes back. */
  remembered?: RememberedItem;
  /** A human message: the bubble it answers. */
  replyTo?: ChatReplyTo;
  seq: number;
  /**
   * A system line such as "Added the repo api": the lead changed its project's setup, which `project_setup_undo`
   * takes back.
   */
  setupChanged?: SetupChanged;
  /**
   * A system line "Saved a skill: …": a project's lead saved or changed one of its skills (`skill_save`); the app links it
   * to the skill.
   */
  skillSaved?: SkillSaved;
  /** A human message: the skills it named with `$name`, which the lead's copy lists. */
  skills?: SkillName[];
  state: ChatMessageState;
  /** A system line saying why the bot's turn was stopped and, for a person's Stop, who pressed it ("Max stopped it"), or that a Stop didn't take: it stays in the chat. */
  stop?: true;
  /** Markdown. Empty while a streamed message has no text yet, and for an inline `item`. */
  text: string;
  /**
   * A person's message the lead's turn held when it failed before it replied, by that turn's run: the chat's line said
   * so and asked them to send it again, so it waits on the lead no more. Sending the same words again takes it off.
   */
  turnFailed?: string;
  turnStopped?: true;
  /** Set when the text was last appended to, or an item's state changed. */
  updatedAt?: Timestamp;
  /**
   * A system line with an import card: a lead proposed importing items from 1Password into the vault
   * (`vault_import_propose`); the person answers with `vault_import`.
   */
  vaultImport?: VaultImportCard;
  /**
   * A person's message the lead's machine may already have, still without word of it a day after it was sent: the
   * machine it waits on to come back online. Gone once it is delivered.
   */
  waitingOn?: MachineId;
  /**
   * A system line "Cleanup kept 6 worktrees with unsaved work": the worktrees one nightly cleanup kept for work only
   * they hold.
   */
  worktreesKept?: WorktreesKept;
};

/**
 * `chat.message` data: on each new message, and again when a streamed message is final or an inline item changes
 * state. `message` is the whole message when it fits the event's 2 KB; otherwise read it with `chat_history`
 * (`after: seq - 1`, `limit: 1`).
 */
export type ChatMessageEventData = {
  author: ChatAuthor;
  message?: ChatMessage;
  messageId: ChatMessageId;
  /** Who wrote it, when a person did and `message` is left out: their app knows its own request by it. */
  personId?: PersonId;
  projectRef: ProjectRef;
  seq: number;
  state: ChatMessageState;
};

/** A pinned message of a bot's chat: the same for everyone in it. */
export type ChatMessagePin = {
  author: ChatAuthor;
  /** The name of the key that wrote it: a person's device for a human message, the agent for an agent's. */
  by?: string;
  createdAt: Timestamp;
  messageId: ChatMessageId;
  /** The person who wrote it, when a person did. */
  person?: PersonRef;
  pinnedAt: Timestamp;
  pinnedBy: PersonRef;
  seq: number;
  /** The message's first line with text, at most 160 characters, `…` where cut. */
  text: string;
};

export type ChatMessagePinInput = {
  messageId: ChatMessageId;
  /** True pins it, false unpins it; either is a no-op when it already is. */
  pinned: boolean;
  projectRef: ProjectRef;
};

export type ChatMessagePinsInput = {
  projectRef: ProjectRef;
};

export type ChatMessagePinsOutput = {
  next?: string;
  /** Newest pinned first. A pinned message that is gone is left out. */
  pins: ChatMessagePin[];
  truncated?: boolean;
};

/** `chat.message_pins`: a message of a bot's chat was pinned or unpinned. chat_message_pins reads the list. */
export type ChatMessagePinsEventData = {
  by: PersonRef;
  messageId: ChatMessageId;
  pinned: boolean;
  projectRef: ProjectRef;
};

export type ChatMessageId = string;

export type KnownChatMessageState = "final" | "streaming";
/** KnownChatMessageState, or a value from a newer hub. */
export type ChatMessageState = KnownChatMessageState | (string & {});

/**
 * A message worth the person's look: a showcase, something to try, a risk. It waits, below what the lead waits on
 * you for, until the person has seen the message or dismissed it, and for a day at most. In the app only: it sends
 * no notification.
 */
export type ChatNudge = {
  at: Timestamp;
  /** Why it no longer waits; absent while it does (or once a day has passed). */
  cleared?: ChatNudgeCleared;
  /** What to look at, in a few words: "the Machines page redesign". */
  reason: string;
};

export type ChatNudgeClearInput = {
  /** True: dismissed. Absent: seen. */
  dismissed?: boolean;
  messageId: ChatMessageId;
  projectRef: ProjectRef;
};

export type ChatNudgeClearOutput = {
  next?: string;
  ok: true;
  truncated?: boolean;
};

export type KnownChatNudgeCleared = "dismissed" | "seen" | "replaced" | "expired";
/** KnownChatNudgeCleared, or a value from a newer hub. */
export type ChatNudgeCleared = KnownChatNudgeCleared | (string & {});

/** An inline item that waits on the human: which message, and what it asks for. */
export type ChatOpenItem = {
  /** The person it waits on (its message's `for`); absent: anyone. */
  for?: PersonId;
  kind: ChatOpenItemKind;
  messageId: ChatMessageId;
};

/** `ChatItem`'s kind, or `memory_hold`: a bot memory line held for an admin's OK, one per owner or admin. */
export type KnownChatOpenItemKind = "secret_request" | "command_approval" | "memory_hold";
/** KnownChatOpenItemKind, or a value from a newer hub. */
export type ChatOpenItemKind = KnownChatOpenItemKind | (string & {});

/** A nudge still waiting, in a chat state: its message, and what to look at. */
export type ChatOpenNudge = {
  at: Timestamp;
  messageId: ChatMessageId;
  reason: string;
};

/** A bot's status line, as its lead last wrote it (`checklist`'s `status`): where things stand, in one short line. */
export type ChatStatusLine = {
  at: Timestamp;
  line: string;
};

/**
 * What only a person can end: the model provider refused the login a bot or an agent runs on. `line` is one short
 * sentence with no final period ("Claude key is out of credit"), shown as "Stopped: <line>" wherever the bot is.
 */
export type ModelStop = {
  line: string;
  /** In a chat's state, whose own sign-in it is: only they end it. Absent: an owner or admin does. */
  person?: PersonId;
  /** Whose settings end it: "claude", "openai", "google", "xai", or an added endpoint's "@<id>". */
  provider: string;
  /** `credit`: no money left on the key; `key`: the key is refused; `signed_out`: a person's sign-in ended. */
  why: "credit" | "key" | "signed_out";
};

/**
 * An actionable notice that ended the person's wait without a lead reply (out of credit, expired sign-in,
 * lead stalled/stuck, declined); stays visible across reloads and devices until the person sends again or the lead works or replies.
 */
export type ChatWaitNotice = {
  at: Timestamp;
  label: string;
  /** The bot is stopped until a person ends this: it needs them, and goes on by itself after. */
  stop?: ModelStop;
  tone: "warning" | "danger";
};

/**
 * One bubble of a lead message: `text.slice(start, end)` (UTF-16 offsets, like `ChatDelta.offset`), shown as
 * markdown, or as `block` when it has one (the slice is then the block's fence, its readable fallback).
 */
/**
 * The person's message a lead bubble answers, set by the hub from the bubble's `[m12]` marker only when it isn't the
 * person's latest message before the reply: its id, to jump to, and its first line, to show without loading it.
 */
export type ChatAnswers = {
  /** Its writer's first name, only while more than one person has written in the chat. */
  by?: string;
  messageId: ChatMessageId;
  /** The message's first line, without the quote of a bubble it replied to, cut short with "…". */
  quote: string;
};

export type ChatPart = {
  /** The person's message this bubble answers (see `ChatAnswers`). */
  answers?: ChatAnswers;
  block?: ChatBlock;
  /** An ask whose service was connected; `dismissed` is set with it. */
  connected?: boolean;
  dismissed?: boolean;
  /** Chat sequence when a person pressed Dismiss on this ask; absent when closed by the lead or a merge. */
  dismissedSeq?: number;
  end: number;
  /** A question the lead marked as being about something that went wrong. */
  failed?: true;
  /** A question's order, as the lead named it. Absent: not known. */
  job?: ChatJob;
  /** Whether the lead requests a reply to this bubble. Absent: infer from its words. */
  reply?: "ask" | "info";
  start: number;
};

/** An order, by its title when it was named. */
export type ChatJob = {
  title: string;
  workstreamId: WorkstreamId;
};

/** `chat.pins`: whose pinned chats changed. */
export type ChatPinsData = {
  personId: PersonId;
};

export type ChatPinsGetInput = { [key: string]: unknown };

export type ChatPinsGetOutput = {
  next?: string;
  /** The caller's pinned chats by ref, in their order; empty until they pin one, and for a key with no person. */
  pins: ProjectRef[];
  /** Whether they ever set them: until then a phone sends up the pins it kept on its own. */
  set: boolean;
  truncated?: boolean;
};

export type ChatPinsSetInput = {
  /** The caller's pinned chats in their new order; it replaces the one before. */
  pins: ProjectRef[];
};

export type ChatPinsSetOutput = {
  next?: string;
  pins: ProjectRef[];
  truncated?: boolean;
};

/** How far a person has read one chat. */
export type ChatRead = {
  projectRef: ProjectRef;
  /** The newest message `seq` they have seen there. It only moves forward. */
  seq: number;
  /** They marked it unread by hand. A set that moves `seq` forward without it clears it. */
  unread?: boolean;
};

/** `chat.reads`: whose read marks moved. */
export type ChatReadsData = {
  personId: PersonId;
};

export type ChatReadsGetInput = { [key: string]: unknown };

export type ChatReadsGetOutput = {
  next?: string;
  /** The caller's mark for each chat that has one; empty for a key with no person. A chat without one counts as read. */
  reads: ChatRead[];
  truncated?: boolean;
};

export type ChatReadsSetInput = {
  /** The chats seen, each up to a message. A mark older than the one kept changes nothing. */
  reads: ChatRead[];
};

export type ChatReadsSetOutput = {
  next?: string;
  /** The marks now kept for the chats sent, without those of a bot that is gone or not the caller's to see. */
  reads: ChatRead[];
  truncated?: boolean;
};

/** One of a person's own sections of chats. */
export type ChatSection = {
  /** Its chats by ref. A chat is in one section at most. */
  chats: ProjectRef[];
  /** Made by the app that made the section, and kept as sent: it stays the same when the section is renamed or moved. */
  id: string;
  /** 1 to 40 characters, and no two of a person's sections share one. */
  name: string;
};

/** `chat.sections`: whose sections of chats changed. */
export type ChatSectionsData = {
  personId: PersonId;
};

export type ChatSectionsGetInput = { [key: string]: unknown };

export type ChatSectionsGetOutput = {
  next?: string;
  /** The caller's sections in their order; empty until they make one, and for a key with no person. */
  sections: ChatSection[];
  truncated?: boolean;
};

export type ChatSectionsSetInput = {
  /** The caller's whole list in its new order; it replaces the one before. */
  sections: ChatSection[];
};

export type ChatSectionsSetOutput = {
  next?: string;
  /** The list as stored: names trimmed, without the chats and sections the hub left out. */
  sections: ChatSection[];
  truncated?: boolean;
};

/**
 * The bubble a human message answers: a lead message and the bubble's place in it, as `parts` counts (0 for a
 * message of one bubble). The lead reads that bubble whole over the reply, and when it was written.
 */
export type ChatReplyTo = {
  messageId: ChatMessageId;
  part: number;
};

export type ChatRequestId = string;

export type ChatSendInput = {
  /**
   * A human key only: the app sends this message again, as an earlier call may have delivered it before being cut off.
   * Someone who signed in again since has a new key, so the workspace then also looks for `clientRequestId` among what
   * the same person's ended keys sent here, and it lands once. Never set on a first send. Setting it promises that
   * `clientRequestId` is unique across all of the person's sign-ins: a client that counts its ids must not set it, as
   * it could get an older message back.
   */
  again?: boolean;
  chips?: ChatChip[];
  /** From attachment_put. */
  attachments?: AttachmentId[];
  /**
   * Who the app wrote this message for, as `ready` named them. A key of anyone else is refused (`other_member`) before
   * anything is stored: signed in as someone else since, the app sends no message as them. Absent: whoever holds the
   * key wrote it.
   */
  by?: PersonId;
  /** A human key: where it is written. Absent means the app. */
  client?: ChatClient;
  clientRequestId: string;
  /**
   * A human key only: bots and teammates `@mentioned` alongside the text. `@bot` delivers to that bot's lead as the
   * person's own word and mirrors its reply back here; `@person` notifies teammates who can see this bot. Refused for
   * agent keys, sessions, and people without access to this bot.
   */
  mentions?: ChatMentionInput[];
  /**
   * A human key only: while the lead works, stop its running step and deliver at once (steer_send's `now`). An
   * idle lead takes it as any message.
   */
  now?: boolean;
  projectRef: ProjectRef;
  /**
   * The lead's bubble this answers. `text` still opens with its one-line quote, for clients that show text as it
   * is; the lead reads the whole bubble in its place.
   */
  replyTo?: ChatReplyTo;
  /**
   * Sent from inside a fleetd session: its thread id (FLEETD_THREAD_ID), as the caller reports it. The project's own
   * lead and tasks are refused (they use their fleetd tools), and so is a human key. It catches mistakes; the key,
   * not this field, carries authority.
   */
  session?: ThreadId;
  /** Skills the person named with `$name`: the lead's message lists them, so it uses them. */
  skills?: SkillName[];
  /** Empty only with attachments: a photo sent with no words. */
  text: string;
  /**
   * A human key: the IANA time zone of the device it is written on. The hub keeps it as the person's zone, and the
   * lead reads each of their messages with the time there; one the hub doesn't know is left out, never refused.
   */
  tz?: string;
};

export type ChatSendOutput = {
  /** Why the lead doesn't have it yet, with the fix; absent when it does or is starting. */
  leadWaiting?: string;
  message: ChatMessage;
  next?: string;
  truncated?: boolean;
};

export type ChatStartNowInput = {
  projectRef: ProjectRef;
};

export type ChatStartNowOutput = {
  next?: string;
  /** A start that waited between tries runs now; false when none waited. */
  started: boolean;
  truncated?: boolean;
};

export type ChatStopInput = {
  clientRequestId: string;
  projectRef: ProjectRef;
};

export type ChatStopOutput = {
  /** Optional legacy stop message (absent on hubs that emit `chat.activity` instead). */
  message?: ChatMessage;
  next?: string;
  /** Something was running and stopped: the lead's turn or an agent. */
  stopped: boolean;
  /** Plain-language summary of what stopped. */
  summary?: string;
  truncated?: boolean;
};

/** What a project's approval checker said of an action it didn't let through. */
export type CheckerNote = {
  /** Its reason, in one line. A checker that failed or answered nothing readable says so here. */
  reason: string;
  verdict: CheckerVerdict;
};

/** The checker's verdict on a risky action: go runs it, ask brings the person's card, block refuses it. */
export type CheckerVerdict = "go" | "ask" | "block";

export type ChecklistBlock = {
  items: ChecklistItem[];
  title?: string;
};

/** `checklist.changed`. The items are not in the event; checklist_get reads them. */
export type ChecklistChangedData = {
  /** The lead (`lead:<machine>/<project>`) or a person (`human:<key name>`). */
  by: string;
  done: number;
  /** The person who changed it (`checklist_remove`); absent when the lead did. */
  person?: PersonRef;
  projectRef: ProjectRef;
  total: number;
};

export type ChecklistGetInput = {
  projectRef: ProjectRef;
};

export type ChecklistGetOutput = {
  /** In the lead's order. */
  items: TodoItem[];
  next?: string;
  projectRef: ProjectRef;
  truncated?: boolean;
  /** The last change; absent while the lead has never set one. */
  updatedAt?: Timestamp;
};

export type ChecklistItem = {
  done: boolean;
  text: string;
};

export type ChecklistRemoveInput = {
  /** The items to take off; one already gone is skipped. */
  ids: number[];
  projectRef: ProjectRef;
};

export type ChecklistRemoveOutput = {
  /** The list after it, in the lead's order. */
  items: TodoItem[];
  next?: string;
  projectRef: ProjectRef;
  truncated?: boolean;
  updatedAt?: Timestamp;
};

export type Checkout = {
  machineId: MachineId;
  path: string;
  projectId?: ProjectId;
};

/** The checks on the PR's head, rolled up: any failed is `failing`, else any running is `pending`. */
export type KnownChecksState = "pending" | "passing" | "failing" | "none";
/** KnownChecksState, or a value from a newer hub. */
export type ChecksState = KnownChecksState | (string & {});

export type ChecksSummary = {
  failed: number;
  notRun?: number;
  passed: number;
  pending: number;
  state: ChecksState;
};

export type CiCheckStat = {
  /** Time this check added on critical paths past the second-latest check. */
  criticalExcessMs: number;
  maxMs: number;
  n: number;
  name: string;
  p50Ms: number;
  totalMs: number;
};

/** CI the repository runs. */
export type CiInfo = {
  /** Status checks the default branch requires, from branch protection and rulesets. */
  requiredChecks: string[];
  /** Active GitHub Actions workflows by name (from `.github/workflows` on a checkout without GitHub access). */
  workflows: string[];
};

/** `ci.main`: main-branch CI of a train repo changed state. */
export type CiMainData = {
  failing: string[];
  repo: GitRepo;
  sha: string;
  state: CiState;
};

export type KnownCiState = "green" | "red" | "pending" | "unknown";
/** KnownCiState, or a value from a newer hub. */
export type CiState = KnownCiState | (string & {});

/** Intent fleetd can't otherwise see: a free-text title plus optional exact keys and paths. */
export type Claim = {
  /** `git config user.email` of whoever does the work, for matching their direct pushes. */
  authorEmail?: string;
  base: string;
  /** The branch the work is on; its key too. */
  branch?: string;
  claimId: ClaimId;
  createdAt: Timestamp;
  /** Set once it is no longer active. */
  end?: ClaimEnd;
  expiresAt: Timestamp;
  keys: WorkKey[];
  observed?: ClaimObserved;
  owner: ClaimOwner;
  /** Declared. */
  paths: string[];
  /** When the repo is a project's. */
  projectRef?: ProjectRef;
  renewedAt: Timestamp;
  repoKey: RepoKey;
  state: ClaimState;
  /** "dark mode toggle in settings". */
  title: string;
};

export type ClaimEnd = {
  at: Timestamp;
  /** The commit on the base it landed as. */
  landing?: CommitSha;
  reason: string;
};

export type ClaimId = string;

/** What the claim's branch actually changed, refreshed from the remote branch or the CLI. */
export type ClaimObserved = {
  at: Timestamp;
  headSha?: CommitSha;
  paths: string[];
};

export type ClaimOwner = {
  /** The key it called with; a lead's is its project, as `<machineId>/<projectId>`. */
  keyId: string;
  kind: ClaimOwnerKind;
  /** Who it is to a person: "laptop", a git user.email. */
  label?: string;
};

export type ClaimOwnerKind = "human_session" | "agent_key" | "lead";

export type ClaimState = "active" | "landed" | "released" | "expired";

/**
 * The account a session runs on, as a launch names it. The node resolves it from the secrets it holds: `hub` is
 * the hub's API key (`ANTHROPIC_API_KEY`, and `ANTHROPIC_BASE_URL` with an endpoint), `person` that person's
 * subscription (`CLAUDE_CODE_OAUTH_TOKEN`).
 */
export type ClaudeAccount = {
  kind: "hub";
} | {
  /** One of the person's extra accounts: `<personId>.<32 lowercase hex>`. Absent: their first account. */
  accountId?: ClaudeAccountId;
  kind: "person";
  personId: PersonId;
};

/** One of a person's extra Claude accounts: `<personId>.<32 lowercase hex>` (ClaudeAccount.accountId). */
export type ClaudeAccountId = string;

/** One of a person's Claude accounts as Settings shows it: never the token, only where it is and how much room it has
 * left. */
export type ClaudeAccountRow = {
  account: ClaudeAccount;
  connectedAt: Timestamp;
  lastTest?: ClaudeTest;
  limited?: boolean;
  /** At a usage limit until then: new work goes to another of their accounts meanwhile. */
  limitedUntil?: Timestamp;
  plan?: string;
  /** How much of its usage is left, 0 to 100, from Claude's latest reading of its busiest window; absent until one is
   * read. */
  room?: number;
  sealedOn: ClaudeSealedOn[];
  /** Made by Sign in with Claude; absent: a pasted token. */
  signedIn?: true;
};

export type ClaudeAccountTestInput = {
  account: ClaudeTestTarget;
  /** With account mine: which of the caller's extra accounts; absent: their first. */
  accountId?: ClaudeAccountId;
  /** Where to try it; default: the first machine online that holds it. */
  machineId?: MachineId;
};

export type ClaudeAccountTestOutput = {
  next?: string;
  test: ClaudeTest;
  truncated?: boolean;
};

export type ClaudeAccountsGetInput = { [key: string]: unknown };

export type ClaudeAccountsGetOutput = {
  /** The hub's API configuration, once an admin set one up. */
  hubApi?: ClaudeHubApi;
  /** What projects' leads and work nobody started (automations, train fixes) run on. */
  leadsRunOn: ClaudeRunsOn;
  /** The caller's own setup; absent for a key with no person. */
  me?: PersonClaude;
  next?: string;
  /** Everyone's, for an owner's or admin's device; empty otherwise. */
  people?: PersonClaude[];
  settings: ClaudeSettings;
  truncated?: boolean;
};

/** What a person picked in their own settings. Unset: their subscription once they connect one, else the hub's API. */
export type ClaudeChoice = "subscription" | "hub_api";

export type ClaudeChoiceSetInput = {
  /** Absent: their subscription once connected, else the hub's API. */
  choice?: ClaudeChoice;
};

export type ClaudeChoiceSetOutput = {
  me: PersonClaude;
  next?: string;
  truncated?: boolean;
};

/** an http:// or https:// URL of at most 500 characters, no spaces */
export type ClaudeEndpoint = string;

/** The hub's API configuration as the hub keeps it: never the key, only where it is. */
export type ClaudeHubApi = {
  endpoint?: ClaudeEndpoint;
  lastTest?: ClaudeTest;
  /** Each machine whose node holds the key. A machine missing here runs nothing on it. */
  sealedOn: ClaudeSealedOn[];
  updatedAt: Timestamp;
  updatedBy?: PersonRef;
};

export type ClaudeHubApiRemoveInput = { [key: string]: unknown };

export type ClaudeHubApiRemoveOutput = {
  next?: string;
  ok: true;
  truncated?: boolean;
};

export type ClaudeHubApiSetInput = {
  /** A custom endpoint (ANTHROPIC_BASE_URL); absent: Anthropic's own. */
  endpoint?: ClaudeEndpoint;
  /** The API key sealed to each machine agents run on; empty keeps the saved key, for an endpoint change alone. */
  sealed?: ClaudeSeal[];
};

export type ClaudeHubApiSetOutput = {
  hubApi: ClaudeHubApi;
  /** Machines whose node doesn't hold the key (offline when it was saved): save it again while they are online. */
  missingOn?: MachineId[];
  next?: string;
  truncated?: boolean;
};

/** What some work runs on now: an account, the machines' own login, or a refusal. */
export type ClaudeRunsOn = {
  kind: "machine_login";
} | {
  account: ClaudeAccount;
  kind: "account";
} | {
  fix: string;
  kind: "refused";
  message: string;
};

/** One machine's box of an account's secret. */
export type ClaudeSeal = {
  machineId: MachineId;
  /** `crypto_box_seal` of the key or token to that machine's `boxPubKey`. */
  sealed: SealedSecret;
};

/** A machine whose node holds an account's secret, with the fingerprint it computed. */
export type ClaudeSealedOn = {
  fingerprint: SecretFingerprint;
  machineId: MachineId;
};

/** Hub-wide Claude settings (Settings › Hub › Providers › Anthropic). */
export type ClaudeSettings = {
  /**
   * Members may run their work on the hub's API configuration (on by default). Off, each member connects their
   * own subscription; it never affects owners and admins, projects' leads or work nobody started.
   */
  membersUseHubApi: boolean;
};

export type ClaudeSettingsSetInput = {
  /** Members may run their work on the hub's API configuration. */
  membersUseHubApi: boolean;
};

export type ClaudeSettingsSetOutput = {
  next?: string;
  settings: ClaudeSettings;
  truncated?: boolean;
};

/** Sign in with Claude: the caller's own subscription made on an agent machine, which runs `claude setup-token` and
 * keeps the token it prints. Without code it starts; with code it finishes on the machine where it started. */
export type ClaudeSigninInput = {
  /** One of the caller's extra accounts (ClaudeAccount.accountId): replace that one. Absent with no add: their first
   * account. */
  accountId?: ClaudeAccountId;
  /** Connect another account of the caller's besides those they have: the hub makes its accountId. */
  add?: true;
  /** The code Claude's sign-in page showed; absent starts a sign-in. */
  code?: string;
  /** The machine to sign in on; absent: one already holding the caller's subscription, else the first agent machine
   * online. */
  machineId?: MachineId;
};

export type ClaudeSigninOutput = {
  /** The page to sign in at on the person's own device, then call again with the code it shows. */
  loginUrl?: string;
  me?: PersonClaude;
  missingOn?: MachineId[];
  next?: string;
  /** Signed in: the subscription is connected. */
  signedIn?: true;
  truncated?: boolean;
};

/** A person's connected subscription: never the token, only where it is. */
export type ClaudeSubscription = {
  connectedAt: Timestamp;
  lastTest?: ClaudeTest;
  sealedOn: ClaudeSealedOn[];
  /** Made by Sign in with Claude (claude_signin); absent: a token the person pasted (claude_subscription_set). */
  signedIn?: true;
};

export type ClaudeSubscriptionRemoveInput = {
  /** The account to remove: accountId, or personId for the original sign-in. Absent: the first account. */
  accountId?: ClaudeAccountId | PersonId;
};

export type ClaudeSubscriptionRemoveOutput = {
  me: PersonClaude;
  next?: string;
  truncated?: boolean;
};

export type ClaudeSubscriptionSetInput = {
  /** One of the caller's extra accounts (ClaudeAccount.accountId): replace that one. Absent with no add: their first
   * account. */
  accountId?: ClaudeAccountId;
  /** Connect another account of the caller's besides those they have: the hub makes its accountId. */
  add?: true;
  /** The caller's long-lived token (`claude setup-token`) sealed to each machine agents run on. */
  sealed: ClaudeSeal[];
};

export type ClaudeSubscriptionSetOutput = {
  me: PersonClaude;
  missingOn?: MachineId[];
  next?: string;
  truncated?: boolean;
};

/** The last Test of an account: one tiny `claude -p` call made with it on one machine. */
export type ClaudeTest = {
  at: Timestamp;
  /** What went wrong, in claude's words with the secret masked; absent when it worked. */
  error?: string;
  machineId: MachineId;
  ok: boolean;
};

/** Which account `claude_account_test` tries: the hub's API key (admins), or the caller's own subscription. */
export type ClaudeTestTarget = "hub_api" | "mine";

export type ClonePhase = "starting" | "receiving" | "resolving" | "checking_out" | "inspecting";

/**
 * `HubEvent.data` on `project.clone_progress`: on each phase change and its 100 %, else every 5 percent at most once
 * a second.
 */
export type CloneProgressData = {
  addId: string;
  /** As git prints it, e.g. "12.40 MiB | 3.10 MiB/s". */
  detail?: string;
  /** Absolute, on the event's machine. */
  path: string;
  /** Of this phase. */
  percent?: number;
  phase: ClonePhase;
  repo?: GitRepo;
};

/** Where a clone would go on a machine, and what is there now. */
export type CloneTarget = {
  exists: boolean;
  machineId: MachineId;
  /** Absolute. */
  path: string;
  /** The existing directory is already this project. */
  projectId?: ProjectId;
  /** The existing directory is a checkout of the same repository: `project_add` with `useExisting` adds it. */
  sameRemote: boolean;
};

/**
 * A risky command (prod write, spend, delete, credential use), a session's permission prompt, a purchase or a secure
 * input waits for the human: exactly what it would do, then Approve or Deny. Answered with `approval_answer`, naming
 * `requestId`. Exactly one of `gated`, `taskGated`, `permission`, `purchase` and `secureInput`.
 */
export type CommandApprovalItem = {
  answeredAt?: Timestamp;
  /** The key name of the person who answered. */
  by?: string;
  /**
   * The person who said yes or no, once one did, on a workspace of several people: the card then stays in the chat as
   * "Approved by Ada". Absent on a workspace of one, whose answered cards leave the chat.
   */
  byPerson?: PersonRef;
  exitCode?: number;
  /** Once it ran or failed: when the result came back. */
  finishedAt?: Timestamp;
  /** A gated command: exactly what runs once approved. */
  gated?: GatedRunSpec;
  /** Approval for a running writer on a verified linked computer, never also gated. */
  taskGated?: TaskGatedRunSpec;
  /** Where it runs, or the machine of the session that asks. */
  machineId: MachineId;
  /** Why it is open again ("not run: the node was offline when approved"), or why it failed without running. */
  note?: string;
  /** The end of the output, once it ran. */
  outputTail?: string;
  /**
   * A session's permission prompt: the tool and what it would do. Boxed: with its input it is large beside the
   * item's other fields, and every chat item would carry its size.
   */
  permission?: ToolPermission;
  /**
   * A project's purchase (purchase_request): the shop, the total, what it buys and the card. Approved, the project's node
   * fills the card into that checkout once. Boxed, as `permission` is.
   */
  purchase?: Purchase;
  requestId: ChatRequestId;
  /** A project's secure input from a 1Password field: approved, its node fills that field once. */
  secureInput?: SecureInput;
  state: CommandApprovalState;
};

export type KnownCommandApprovalState = "open" | "approved" | "denied" | "ran" | "failed";
/** KnownCommandApprovalState, or a value from a newer hub. */
export type CommandApprovalState = KnownCommandApprovalState | (string & {});

export type CommandStat = {
  failed: number;
  family: string;
  label: string;
  maxMs: number;
  n: number;
  p50Ms: number;
  /** Per call: each call's own interval, which may overlap others. */
  totalMs: number;
};

/** Full lowercase hex commit SHA, 40 or 64 characters */
export type CommitSha = string;

/**
 * A repo's computer image: its setup commands run once, kept as the disk new agents start from (a hosted provider's
 * snapshot), so their setup doesn't run again. `builtAt` and `bytes` describe the image agents start
 * from now, kept through a rebuild and a failed build.
 */
export type ComputerImage = {
  /** The image agents start from now; absent when there is none. */
  builtAt?: Timestamp;
  /** Its size on disk; absent when the provider doesn't say. */
  bytes?: number;
  /** When the last build failed (`failed`). */
  failedAt?: Timestamp;
  /** The end of the failed build's log (`failed`), at most 4000 characters. */
  log?: string;
  /** When the build under way started (`building`). */
  startedAt?: Timestamp;
  state: ComputerImageState;
  /** Where it is kept: a hosted provider's snapshot. */
  where?: ComputerImageWhere;
};

/** none: no setup commands, or no image yet and none building; building; ready; failed: the last build failed. */
export type KnownComputerImageState = "none" | "building" | "ready" | "failed";
/** KnownComputerImageState, or a value from a newer hub. */
export type ComputerImageState = KnownComputerImageState | (string & {});

/** The hosted provider whose snapshot holds it. */
export type KnownComputerImageWhere = "boat";
/** KnownComputerImageWhere, or a value from a newer hub. */
export type ComputerImageWhere = KnownComputerImageWhere | (string & {});

export type Coverage = {
  /** The read hit its span cap and kept the newest spans. */
  capped?: boolean;
  complete: boolean;
  /**
   * Spans are kept only from here (retention): span lists, commands, CI checks and insights start here, while
   * category totals before it come from the daily roll-ups.
   */
  detailSince?: Timestamp;
  gaps: Gap[];
};

export type CriticalPath = {
  endMs: number;
  /** Time with nothing running, which points at missing data. */
  nothingRunningMs: number;
  /** Agent time minus the path. */
  offPathMs: number;
  /** Oldest first; they add up to `end_ms - start_ms`. */
  segments: PathSegment[];
  /** True when the order had more segments than fit; the totals still cover them all. */
  segmentsTruncated: boolean;
  startMs: number;
  totals: CategoryMs[];
};

export type Currency = string;

/** Who answered a permission prompt. */
export type DecidedBy = "lead" | "human" | "policy" | "hub_rule";

export type Decision = {
  at: Timestamp;
  /** Who recorded it: the agent key name, "lead:<machineId>/<projectId>" or "human:<device>". */
  by?: string;
  decisionId: DecisionId;
  key: DecisionKey;
  /** The person who recorded it, for a human key's decision. Absent from a hub before people. */
  person?: PersonRef;
  /** Who took it back, when a person revoked it (`decisions_overturn` without a value). */
  retired?: DecisionRetired;
  scope: DecisionScope;
  source: DecisionSource;
  state: DecisionState;
  /** The earlier active decision on the same key and scope that this one replaced. */
  supersedes?: DecisionId;
  value: string;
  why?: string;
};

export type DecisionId = string;

/** Lowercase dotted slug, [a-z0-9]+(.[a-z0-9_-]+)*, at most 80 */
export type DecisionKey = string;

export type DecisionOrder = {
  title: string;
  workstreamId: WorkstreamId;
};

/** A revoke: by "human:<device>", at, and the person's why. */
export type DecisionRetired = {
  at: Timestamp;
  by: string;
  /** The person who took it back. Absent from a hub before people. */
  person?: PersonRef;
  why?: string;
};

export type DecisionScope = {
  kind: "global";
} | {
  kind: "project";
  projectRef: ProjectRef;
} | {
  kind: "workstream";
  workstreamId: WorkstreamId;
};

/** Filled by the hub from the caller: a human device, an agent key, or a lead-side call. */
export type DecisionSource = "human" | "lead" | "agent";

export type DecisionState = "active" | "superseded" | "retired";

export type DecisionsListInput = {
  limit?: number;
  projectRef: ProjectRef;
};

export type DecisionsListOutput = {
  /** Every state: active, superseded and retired. */
  decisions: Decision[];
  next?: string;
  /** The order each workstream-scoped decision belongs to, by its title. */
  orders: DecisionOrder[];
  truncated?: boolean;
};

export type DecisionsOverturnInput = {
  decisionId: DecisionId;
  /** Absent: revoke, and the key goes unanswered again. Present: a new decision on the same key and scope. */
  value?: string;
  why: string;
};

export type DecisionsOverturnOutput = {
  /** The replacement, when a value was given. */
  decision?: Decision;
  next?: string;
  /** The decision overturned: retired, or superseded by `decision`. */
  overturned: Decision;
  truncated?: boolean;
};

export type DecisionsRecordInput = {
  key: DecisionKey;
  scope: DecisionScope;
  value: string;
  why?: string;
};

export type DecisionsRecordOutput = {
  decision: Decision;
  next?: string;
  truncated?: boolean;
};

export type DecisionsSearchInput = {
  limit?: number;
  query: string;
  /** Absent: every scope. */
  scope?: DecisionScope;
};

export type DecisionsSearchOutput = {
  /** Best match first; active decisions only. */
  decisions: Decision[];
  next?: string;
  truncated?: boolean;
};

/** How a delivered steer was taken in. */
export type DeliveredHow = "turn" | "boundary" | "stopped" | "joined";

/**
 * Where a desktop session's apps run: in a fresh container of the node's pinned image (docker or podman), as the
 * node's user on an Xvfb display of their own with a fresh home directory, or on the agents' Mac's own screen
 * (`mac`), where they stay after the session.
 */
export type KnownDesktopBackend = "container" | "xvfb" | "mac";
/** KnownDesktopBackend, or a value from a newer hub. */
export type DesktopBackend = KnownDesktopBackend | (string & {});

export type DesktopHealth = {
  /** What sessions run in: a container where the node has docker or podman, else Xvfb. */
  backend?: DesktopBackend;
  /** The command a person runs to fix it, when there is one. */
  fix?: string;
  /** Plain words: what sessions use, or what is missing. */
  message: string;
  state: DesktopState;
};

/** Where a node's Linux desktop sessions stand, for the doctor. */
export type KnownDesktopState = "ready" | "preparing" | "unavailable";
/** KnownDesktopState, or a value from a newer hub. */
export type DesktopState = KnownDesktopState | (string & {});

export type DeviceRevokeInput = {
  keyId: string;
};

export type DeviceRevokeOutput = {
  device: AgentKeyInfo;
  next?: string;
  truncated?: boolean;
};

/** Changes to show: the files with their hunks, or a PR whose diff the client reads. Exactly one of the two. */
export type DiffBlock = {
  files?: DiffFile[];
  pr?: PrBlock;
  title?: string;
};

export type DiffFile = {
  /** Unified-diff hunks, each from its `@@` line. */
  hunks: string[];
  path: string;
};

/** One line of a file's diff. Secrets are replaced by `[secret]`. */
export type DiffLine = {
  /** The line was longer than `PR_DIFF_LINE_MAX` and is cut. */
  cut?: boolean;
  kind: DiffLineKind;
  /** Line number in the new file (context and added lines; a hunk's start). */
  new?: number;
  /** Line number in the old file (context and deleted lines; a hunk's start). */
  old?: number;
  /** Without the leading "+", "-" or " ". */
  text: string;
};

export type KnownDiffLineKind = "context" | "add" | "del" | "hunk";
/** KnownDiffLineKind, or a value from a newer hub. */
export type DiffLineKind = KnownDiffLineKind | (string & {});

export type DoctorCheck = {
  /**
   * A machine's check: when that machine's checks last ran, which another machine's run doesn't move. Absent on the
   * hub's own checks and from older hubs.
   */
  checkedAt?: Timestamp;
  /** Absent when there is nothing to do. */
  fix?: DoctorFix;
  id: DoctorCheckId;
  /** Set when scope is machine. */
  machineId?: MachineId;
  /** Plain language. */
  message: string;
  scope: DoctorScope;
  status: DoctorStatus;
};

export type DoctorCheckId = string;

/** `auto`: doctor_fix runs it. `manual`: a person runs `command` (where the label says). */
export type DoctorFix = {
  command?: string;
  kind: DoctorFixKind;
  label: string;
  /**
   * Where `command` runs: `hub` on the hub's machine, `machine` on the check's machine. Absent from a hub before
   * it: where the label says.
   */
  on?: DoctorScope;
};

export type DoctorFixInput = {
  checkId: DoctorCheckId;
};

export type DoctorFixKind = "auto" | "manual";

export type DoctorFixOutput = {
  /** The check, run again after the fix. */
  check: DoctorCheck;
  next?: string;
  /** What the fix did, in plain words. */
  ran: string;
  truncated?: boolean;
};

export type DoctorListInput = {
  machineId?: MachineId;
  rerun?: boolean;
};

export type DoctorListOutput = {
  /**
   * When these results were taken: the latest run of any of them, the hub's own or a machine's. A machine's own
   * time is on its checks.
   */
  checkedAt: Timestamp;
  /** Hub checks first, then each machine's, in a fixed order. */
  checks: DoctorCheck[];
  next?: string;
  truncated?: boolean;
};

export type DoctorScope = "hub" | "machine";

/** `unknown`: the hub could not look (machine offline, nothing to read). */
export type DoctorStatus = "ok" | "warn" | "fail" | "unknown";

/**
 * How hard a model thinks: what a profile runs at, as Claude Code's `--effort` takes it, or a node reports a
 * session's.
 */
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/** Who keeps a safety rule when the prompt no longer says it. */
export type Enforcement = "code" | "prompt";

export type EnvName = string;

/** A variable's sealed field. */
export type EnvSecret = {
  value: string;
};

export type EnvValue = string;

export type EnvVarKind = "plain" | "secret";

export type EnvVarName = string;

/** One variable to add or replace. */
export type EnvVarSet = {
  kind: "plain";
  name: EnvVarName;
  value: EnvValue;
} | {
  kind: "secret";
  name: EnvVarName;
  sealed: SealedSecret;
};

export type ErrorCode = "machine_offline" | "not_found" | "forbidden" | "invalid" | "failed";

/** A refusal an app acts on. */
export type KnownErrorReason = "no_project" | "same_repo_there" | "needs_https" | "claude_signin_needs_credits" | "not_now" | "other_member" | "sent" | "answered";
/** `project_repo_add` of a url whose folder already holds that repo, used by no bot: add it as it is (`useExisting`) or as a separate copy (`copy`). */
export const SAME_REPO_THERE = "same_repo_there" satisfies KnownErrorReason;
/** `mcp_oauth_start` of a service that takes only an https sign-in address, from a workspace without one: the app offers `https_address_add`. */
export const NEEDS_HTTPS = "needs_https" satisfies KnownErrorReason;
export const CLAUDE_SIGNIN_NEEDS_CREDITS = "claude_signin_needs_credits" satisfies KnownErrorReason;
/** A refusal that passes by itself in a moment (a busy workspace's limit for this minute, an update going on): the app keeps the message and sends it again. */
export const NOT_NOW = "not_now" satisfies KnownErrorReason;
/** A message or file written by another member than the one whose key sends it: the app keeps it for its writer. */
export const OTHER_MEMBER = "other_member" satisfies KnownErrorReason;
/** `inbox_undo` of an answer that went out: it can't be taken back any more. */
export const SENT = "sent" satisfies KnownErrorReason;
/** `inbox_answer` of an item that has an answer already, or no longer waits: read the list again. */
export const ANSWERED = "answered" satisfies KnownErrorReason;
/** KnownErrorReason, or a value from a newer hub. */
export type ErrorReason = KnownErrorReason | (string & {});

export type EventSeq = number;

export type EventsListInput = {
  before?: EventSeq;
  /** Also the hub's own events, which name no machine or project (a device paired). */
  hubWide?: boolean;
  limit?: number;
  projectRef: ProjectRef;
  /** Only these types; absent: every type. */
  types?: HubEventType[];
};

export type EventsListOutput = {
  /** Newest first. */
  events: HubEvent[];
  /** More events before the last one of this page. */
  more: boolean;
  next?: string;
  truncated?: boolean;
};

export type EventsWaitInput = {
  /** Absent means start at the current end. */
  cursor?: EventSeq;
  machineId?: MachineId;
  timeoutSec?: number;
  types?: HubEventType[];
};

export type EventsWaitOutput = {
  cursor: EventSeq;
  events: HubEvent[];
  more: boolean;
  next?: string;
  truncated?: boolean;
};

/** `project.fetch_failed` data: the start that found the remote unfetchable. */
export type FetchFailedData = {
  base: WorktreeBase;
  /** A command for a person to run, e.g. "gh auth login". */
  fix?: string;
  /** The whole line, which the summary may cut: what failed, the fix, and where agents start from meanwhile. */
  message: string;
  projectRef: ProjectRef;
  taskId: TaskId;
};

export type FiredIn = "current" | "compare" | "both";

export type FleetStatus = {
  /** Latest failed, waiting and usage-limited events, and PRs the merge train sent back to their authors. */
  attention: HubEvent[];
  /** Each project's chat: whether its lead waits on you, whether it works. Absent from hubs without chat. */
  chats?: ProjectChatState[];
  cursor: EventSeq;
  machines: Machine[];
  /** When to notify the human; absent from older hubs. */
  notify?: NotifyPolicy;
  projects: ProjectSummary[];
  /** Absent until the hub runs the slot board (M5). */
  slots?: SlotState;
  /**
   * The app snapshot only: the update going on, or the last one (`hub.update`'s data). Absent when the hub never
   * updated itself, and from fleetd_status.
   */
  update?: HubUpdateData;
};

export type FleetdStatusInput = { [key: string]: unknown };

export type FleetdStatusOutput = {
  /** Latest failed, waiting and usage-limited events, and PRs the merge train sent back to their authors. */
  attention: HubEvent[];
  /** Each project's chat: whether its lead waits on you, whether it works. Absent from hubs without chat. */
  chats?: ProjectChatState[];
  cursor: EventSeq;
  machines: Machine[];
  next?: string;
  /** When to notify the human; absent from older hubs. */
  notify?: NotifyPolicy;
  projects: ProjectSummary[];
  /** Absent until the hub runs the slot board (M5). */
  slots?: SlotState;
  truncated?: boolean;
  /**
   * The app snapshot only: the update going on, or the last one (`hub.update`'s data). Absent when the hub never
   * updated itself, and from fleetd_status.
   */
  update?: HubUpdateData;
};

/** A git checkout found on a machine (under ~/src, ~/code, ~/projects, ~/dev and similar, at most two levels down). */
export type FoundRepo = {
  /** The directory's name. */
  name: string;
  /** Absolute. */
  path: string;
  /** Set when the checkout is already a project. */
  projectId?: ProjectId;
  /** The origin remote, shortened: "github.com/acme/storefront". */
  remote?: string;
  /** When the remote is on GitHub. */
  repo?: GitRepo;
};

/** A rectangle in the frame's pixels, from its top left corner. */
export type FrameBox = {
  height: number;
  width: number;
  x: number;
  y: number;
};

export type Gap = {
  count?: number;
  fromMs: number;
  lane?: string;
  machineId?: MachineId;
  toMs: number;
  why: GapWhy;
};

export type GapWhy = "node_older" | "node_dropped" | "hub_dropped" | "no_node_spans" | "nothing_running";

export type GatedClass = "irreversible" | "money" | "credential";

/** Stored with the approval and never changed: the human approves exactly these bytes. */
export type GatedRunSpec = {
  argv: string[];
  class: GatedClass;
  cwd?: string;
  reason: string;
  secretEnv?: SecretEnvEntry[];
  timeoutSec: number;
};

export type TaskGatedRunSpec = {
  argv: string[];
  class: GatedClass;
  cwd: string;
  reason: string;
  timeoutSec: number;
  confirmationId: string;
  machineId: MachineId;
  machineName: string;
  taskId: TaskId;
};

/** Where a repo's merges are read from. */
export type KnownGitHost = "github" | "gitcafe" | "origin" | "gitlab" | "gitea" | "bitbucket" | "azure_devops" | "git";
/** KnownGitHost, or a value from a newer hub. */
/** The team's Gemini API key as the hub keeps it (gemini_key_set): never the key, only where it is. */
export type GeminiKey = {
  /** A gateway of its own (GOOGLE_GEMINI_BASE_URL); absent: Google's own. */
  endpoint?: ClaudeEndpoint;
  /** Its last gemini_key_test: whether Google took it. */
  lastTest?: ClaudeTest;
  /** Each machine whose node holds the key. */
  sealedOn: ClaudeSealedOn[];
  updatedAt: Timestamp;
  updatedBy?: PersonRef;
};

export type GeminiKeyRemoveInput = { [key: string]: unknown };

export type GeminiKeyRemoveOutput = {
  next?: string;
  ok: true;
  truncated?: boolean;
};

export type GeminiKeyTestInput = { [key: string]: unknown };

export type GeminiKeyTestOutput = {
  next?: string;
  test: ClaudeTest;
  truncated?: boolean;
};

export type GeminiKeySetInput = {
  /** A gateway of its own (GOOGLE_GEMINI_BASE_URL); absent: Google's own. */
  endpoint?: ClaudeEndpoint;
  /** The key sealed to each machine agents run on; empty keeps the saved key, for an endpoint change alone. */
  sealed?: ClaudeSeal[];
};

export type GeminiKeySetOutput = {
  geminiKey: GeminiKey;
  /** Machines whose node doesn't hold the key (offline when it was saved): save it again while they are online. */
  missingOn?: MachineId[];
  next?: string;
  truncated?: boolean;
};

/** The workspace's OpenAI API key as the hub keeps it (openai_key_set): never the key, only where it is. */
export type OpenaiKey = {
  /** An OpenAI-compatible endpoint of its own (OPENAI_BASE_URL): https, or http on localhost; absent: OpenAI's own. */
  endpoint?: ClaudeEndpoint;
  /** Its last openai_key_test: whether OpenAI took it. */
  lastTest?: ClaudeTest;
  /** Each machine whose node holds the key. */
  sealedOn: ClaudeSealedOn[];
  updatedAt: Timestamp;
  updatedBy?: PersonRef;
};

export type OpenaiKeyRemoveInput = { [key: string]: unknown };

export type OpenaiKeyRemoveOutput = {
  next?: string;
  ok: true;
  truncated?: boolean;
};

export type OpenaiKeyTestInput = { [key: string]: unknown };

export type OpenaiKeyTestOutput = {
  next?: string;
  test: ClaudeTest;
  truncated?: boolean;
};

export type OpenaiKeySetInput = {
  /** An OpenAI-compatible endpoint of its own (OPENAI_BASE_URL): https, or http on localhost; absent: OpenAI's own. */
  endpoint?: ClaudeEndpoint;
  /** The key sealed to each machine agents run on; empty keeps the saved key, for an endpoint change alone. */
  sealed?: ClaudeSeal[];
};

export type OpenaiKeySetOutput = {
  /** Machines whose node doesn't hold the key (offline when it was saved): save it again while they are online. */
  missingOn?: MachineId[];
  next?: string;
  openaiKey: OpenaiKey;
  truncated?: boolean;
};

export type OpenaiStatusInput = { [key: string]: unknown };

export type OpenaiStatusOutput = {
  /** Kept empty for compatibility: a bot's OPENAI_API_KEY reaches its shell commands only, never Codex's login. */
  keyIn: ProjectRef[];
  next?: string;
  /** The workspace's OpenAI key, once an admin saved one (openai_key_set). */
  teamKey?: OpenaiKey;
  truncated?: boolean;
};

export type XaiKey = {
  /** An xAI-compatible endpoint of its own (GROK_XAI_API_BASE_URL): https, or http on localhost; absent: xAI's own. */
  endpoint?: ClaudeEndpoint;
  /** Its last xai_key_test: whether xAI took it. */
  lastTest?: ClaudeTest;
  /** Each machine whose node holds the key. */
  sealedOn: ClaudeSealedOn[];
  updatedAt: Timestamp;
  updatedBy?: PersonRef;
};

export type XaiKeyRemoveInput = { [key: string]: unknown };

export type XaiKeyRemoveOutput = {
  next?: string;
  ok: true;
  truncated?: boolean;
};

export type XaiKeyTestInput = { [key: string]: unknown };

export type XaiKeyTestOutput = {
  next?: string;
  test: ClaudeTest;
  truncated?: boolean;
};

export type XaiKeySetInput = {
  /** An xAI-compatible endpoint of its own (GROK_XAI_API_BASE_URL): https, or http on localhost; absent: xAI's own. */
  endpoint?: ClaudeEndpoint;
  /** The key sealed to each machine agents run on; empty keeps the saved key, for an endpoint change alone. */
  sealed?: ClaudeSeal[];
};

export type XaiKeySetOutput = {
  /** Machines whose node doesn't hold the key (offline when it was saved): save it again while they are online. */
  missingOn?: MachineId[];
  next?: string;
  xaiKey: XaiKey;
  truncated?: boolean;
};

export type XaiStatusInput = { [key: string]: unknown };

export type XaiStatusOutput = {
  /** Kept empty for compatibility: a bot's XAI_API_KEY reaches its shell commands only, never Grok Build's login. */
  keyIn: ProjectRef[];
  next?: string;
  /** The workspace's xAI key, once an admin saved one (xai_key_set). */
  teamKey?: XaiKey;
  truncated?: boolean;
};

export type GitHost = KnownGitHost | (string & {});

/** A repository `gh repo list` returned, for the user or one of their orgs. */
export type GitHubCandidate = {
  /** Machines that already have a checkout of it. */
  checkouts: Checkout[];
  description?: string;
  private: boolean;
  pushedAt?: string;
  repo: GitHubRepo;
  url: string;
};

/** https://github.com/<owner>/<name>/pull/<n> */
export type GitHubPrUrl = string;

/** GitHub repository as owner/name */
export type GitHubRepo = string;

export type GitPrUrl = string;
export type GitRepo = string;

/** The GitHub part of `project_discover`: `gh repo list` and the workspace's GitHub App's repositories, most recently pushed first. */
export type GitHubRepos = {
  /** Where the list came from: "hub" (gh on the hub machine), a machine id (gh there), or "app" (the workspace's GitHub App alone). Absent when neither lists anything. */
  ghOn?: string;
  /** The login and the orgs listed, in order. */
  owners: string[];
  problem?: ProjectProblem;
  repos: GitHubCandidate[];
};

/** A person's own GitHub account, as the hub keeps it: no token. */
export type GithubAccount = {
  connectedAt: Timestamp;
  /** GitHub no longer takes its refresh token (revoked, or six months unused): Connect again. */
  lapsed?: boolean;
  login: string;
  userId: number;
};

/** The hub's App, as the hub keeps it: no key and no secret. */
export type GithubApp = {
  appId: number;
  /** What people sign in through it with (not a secret). */
  clientId: string;
  createdAt: Timestamp;
  /** Its public page on GitHub. */
  htmlUrl: string;
  /** Where it is installed, as the last Test (or token) read them. */
  installations?: GithubInstallation[];
  lastTest?: GithubAppTest;
  name: string;
  /** The account or organization that owns it. */
  owner: string;
  /** Its settings on GitHub, under its owner's: where it is changed or deleted. */
  settingsUrl: string;
  /** From GitHub's answer, never from the name proposed: the admin may rename it on GitHub's form. */
  slug: string;
};

export type GithubAppCreateInput = {
  /** From GitHub's redirect. */
  code: GithubManifestCode;
};

export type GithubAppCreateOutput = {
  app: GithubApp;
  /** GitHub's page that installs it on the repositories the admin picks; a `state` of the caller's own comes back with the sign-in after it. */
  installUrl?: string;
  next?: string;
  truncated?: boolean;
};

export type GithubAppGetInput = { [key: string]: unknown };

export type GithubAppGetOutput = {
  /** None until an admin creates one. */
  app?: GithubApp;
  /** GitHub's sign-in page, which `github_connect`'s code comes from (with the App's clientId). */
  authorizeUrl: string;
  /**
   * The caller's own GitHub account, connected through the App; absent until they connect, or for a key with no
   * person.
   */
  me?: GithubAccount;
  next?: string;
  /** Everyone's connection, for an owner's or admin's device; empty otherwise. */
  people?: PersonGithub[];
  /** What it asks for on each repository, as the manifest has it: `[name, read|write]`. */
  permissions: [string, string][];
  truncated?: boolean;
};

export type GithubAppManifestInput = {
  /**
   * Where GitHub sends the admin's sign-in right after they install the App: the same trip's loopback port, so creating,
   * installing and connecting is one trip. Absent: the port-less loopback only.
   */
  callback?: GithubLoopback;
  /** What the admin's GitHub shows it as: `fleetd on <host>`. GitHub may ask for another when it is taken. */
  name: GithubAppName;
  /** Make it in this organization; absent: in the admin's own account. */
  organization?: GithubLogin;
  /** Where GitHub sends the admin back with the code: the loopback page that posted the manifest. */
  redirect: LoopbackUri;
};

export type GithubAppManifestOutput = {
  /** The manifest, JSON. */
  manifest: string;
  /** The App's name in the manifest: the one asked for, or `<name> 2`, `<name> 3`… when GitHub has an App by that name already. */
  name?: string;
  next?: string;
  /** GitHub's page to post the manifest to, as a form field `manifest`, with a `state` of the caller's own. */
  postTo: string;
  truncated?: boolean;
};

export type GithubAppName = string;

export type GithubAppRemoveInput = { [key: string]: unknown };

export type GithubAppRemoveOutput = {
  next?: string;
  /** Its settings on GitHub, where it is deleted too. */
  settingsUrl: string;
  truncated?: boolean;
};

/** What the last Test said. */
export type GithubAppTest = {
  at: Timestamp;
  ok: boolean;
  /** In a line a person can act on. */
  said: string;
};

export type GithubAppTestInput = { [key: string]: unknown };

export type GithubAppTestOutput = {
  app: GithubApp;
  next?: string;
  truncated?: boolean;
};

export type GithubCode = string;

export type GithubConnectInput = {
  /** From GitHub's redirect. */
  code: GithubCode;
  /** The PKCE verifier whose challenge the sign-in was opened with; absent for the sign-in GitHub opens itself right after an install. */
  codeVerifier?: PkceVerifier;
  /** The loopback address the code was sent to. */
  redirectUri: GithubLoopback;
};

export type GithubConnectOutput = {
  me: GithubAccount;
  next?: string;
  truncated?: boolean;
};

export type GithubDisconnectInput = { [key: string]: unknown };

export type GithubDisconnectOutput = {
  next?: string;
  /** GitHub confirmed the token is revoked. */
  revoked: boolean;
  truncated?: boolean;
};

/** One installation of the App: an account or organization, and the repositories it reaches there. */
export type GithubInstallation = {
  account: string;
  /** Every repository of the account, now and later. */
  allRepositories: boolean;
  installationId: number;
  /** With chosen repositories: their `owner/name`, the first 100. */
  repositories?: string[];
  /** How many it reaches. */
  repositoryCount: number;
};

export type GithubLogin = string;

export type GithubLoopback = string;

export type GithubManifestCode = string;

export type GoogleConnectInput = {
  /** Another account is added, on a server of its own; one connected already is signed in again where it is. */
  add?: boolean;
  /** Where this app reaches the hub: Google's sign-in sends the person's browser back there. Absent: the hub's own URL. */
  hubUrl?: string;
  /**
   * Where this app listens on its own computer, `http://127.0.0.1:<port>/<path>`, or the phone app's `fleetd://oauth/callback`: a self-hosted hub sends the browser
   * on to it, and the app finishes with `oauth_finish`. A self-hosted hub refuses a start without one.
   */
  returnTo?: string;
  /**
   * The Google account to sign in to again, by its server's name; only that one changes. With neither this nor `add`, as
   * from an app that knows of one account: the first is connected, and with one there, only an address that is
   * connected or was is signed in again; any other connects nothing.
   */
  server?: McpServerName;
};

export type GoogleConnectOutput = {
  next?: string;
  /** The server this sign-in is on: its `oauth` says how it goes. One added for an account already connected is
   * removed once that is known, and the account's own server moves on instead. */
  server?: McpServerName;
  truncated?: boolean;
  /** Open this in the person's browser: the way to Google's sign-in page, good once and for a few minutes. */
  url: string;
};

export type GoogleKeySetInput = {
  /** The workspace's own auth config at Composio (`ac_…`), for its own Google app. Absent: Composio's shared Google app. */
  authConfigId?: string;
  /** `{"key":"<the workspace's own Composio API key>"}`, sealed to the hub's own box key (vault_status's hubBoxKey). */
  sealed: SealedSecret;
};

export type GoogleKeySetOutput = {
  next?: string;
  ok: true;
  truncated?: boolean;
};

/**
 * Google (Gmail, Calendar, Drive, Docs, Sheets) as this workspace can offer it. Each account connected is a team server
 * of its own with a `provider`, its address in `oauth.account`.
 */
export type GoogleState = {
  /** It can be connected here. */
  available: boolean;
  /** A self-hosted workspace has no working Composio key yet: google_key_set first. */
  needsKey: boolean;
  /** It takes several accounts, and google_connect a `server`. Absent on a hub from before that: one account alone. */
  several?: boolean;
};

export type Grant = {
  machines: GrantMachines;
  role: Role;
};

export type GrantMachines = Star | MachineId[];

/** The workspace's own app on GitCafe or Origin, as the hub keeps it: no key and no token. */
export type HostApp = {
  /** The organization (GitCafe) or namespace (Origin) it is installed on; absent until an installation is connected. */
  account?: string;
  /** The app's id on the host (not a secret). */
  appId: string;
  createdAt: Timestamp;
  /** While `state` is `disconnecting`: what is left of it. */
  disconnect?: HostAppDisconnect;
  host: HostAppHost;
  /**
   * The host's page that installs the app; add a `state` of the caller's own to its query. Absent while disconnecting,
   * and on GitCafe without the app's slug.
   */
  installUrl?: string;
  /** The installation the admin connected, which the app's own key could read. */
  installationId?: string;
  /** GitCafe: the Key ID the app's public key is registered under. */
  keyId?: string;
  lastTest?: HostAppTest;
  /**
   * What the app asks for and the installation was not given, in the host's own names; empty or absent when it has
   * everything.
   */
  missing?: string[];
  /** The host's name, for people: `GitCafe`, `Origin`. */
  name: string;
  /** Origin: the callback the app was registered with, which its install page returns to. */
  redirect?: string;
  /** GitCafe: the app's slug, which its install page is named by. */
  slug?: string;
  state: HostAppState;
  /** Where an admin uninstalls it on the host, once it is installed. */
  uninstallUrl?: string;
};

/** A disconnect still to finish. */
export type HostAppDisconnect = {
  /**
   * Machines that are offline and still hold a token handed to an order: it ends by itself within 15 minutes, and is
   * taken out when the machine returns.
   */
  machinesHolding: string[];
  /** In a line a person can act on: `Uninstall fleetd on GitCafe to finish.` */
  said: string;
  startedAt: Timestamp;
  /** The host's own read last showed the installation. The app and its key are forgotten once it doesn't. */
  stillInstalled: boolean;
};

export type HostAppDisconnectInput = {
  host: HostAppHost;
};

export type HostAppDisconnectOutput = {
  /** The app while the host still shows its installation; absent once it is gone and forgotten. */
  app?: HostApp;
  /**
   * The workspace has forgotten the app and its key: the host's own read no longer shows the installation, or the host
   * no longer takes the app's key, so nothing could be read (`said` then says the app may still be installed, and
   * `uninstallUrl` is where to look).
   */
  done: boolean;
  /**
   * Machines that are offline and still hold a token: it ends by itself within 15 minutes, and is taken out when the
   * machine returns.
   */
  machinesHolding: string[];
  next?: string;
  /** What is left, in a line. */
  said: string;
  truncated?: boolean;
  /** Where an admin uninstalls it on the host, while it is or may still be installed. */
  uninstallUrl?: string;
};

export type HostAppGetInput = { [key: string]: unknown };

export type HostAppGetOutput = {
  /** One per host an admin has set up; none for a host never set up or disconnected. */
  apps: HostApp[];
  next?: string;
  truncated?: boolean;
};

export type HostAppGuideInput = {
  host: HostAppHost;
  /** What the app is called on the host. Absent: fleetd. */
  name?: string;
  /** GitCafe: the organization the app is made in, for the link to its Apps page. */
  organization?: string;
  /**
   * Where the host sends the admin after the install, with the installation id: a page of the caller's own (HTTPS, or a
   * loopback address).
   */
  redirect?: string;
};

export type HostAppGuideOutput = {
  host: HostAppHost;
  /**
   * Commands that make the app's key pair on the admin's own machine: the first writes the private key (what
   * host_app_key_set takes, sealed), the second prints the public half to register on the host.
   */
  keyCommands: string[];
  /** What host_app_key_set then takes from the admin, in order: `appId`, `keyId`, `slug`, `redirect`, `key`. */
  needs: string[];
  next?: string;
  /** The host's page where the admin makes the app. */
  page: string;
  /** What the app asks for, in the host's own names. */
  scopes: string[];
  truncated?: boolean;
  /** What to enter on that page, in its order, each under the host's own label (GitCafe: `Section: Field`). */
  values: HostAppValue[];
};

/** A git host a workspace connects with an app of its own. */
export type HostAppHost = "gitcafe" | "origin";

export type HostAppInstallInput = {
  host: HostAppHost;
  /** From the host's return after the install (`installation_id`). */
  installationId: string;
};

export type HostAppInstallOutput = {
  app: HostApp;
  next?: string;
  truncated?: boolean;
};

export type HostAppKeySetInput = {
  /** The app's id, from its page on the host. */
  appId: string;
  host: HostAppHost;
  /** GitCafe: the Key ID the public key was registered under. */
  keyId?: string;
  /** Origin: the callback the app was registered with, exactly. */
  redirect?: string;
  /**
   * `{"key":"<the app's private key, PEM>"}`, sealed (crypto_box_seal) to the hub's own box key (vault_status's
   * hubBoxKey).
   */
  sealed: SealedSecret;
  /** GitCafe: the app's slug, from its page's address. */
  slug?: string;
};

export type HostAppKeySetOutput = {
  app: HostApp;
  next?: string;
  truncated?: boolean;
};

/** A repo the installation reaches that can't be added, and why. */
export type HostAppRefused = {
  /** fleetd's name for it: `origin.cursor.com/acme/shop`. */
  repo: string;
  /** In a line: `This repo lives on GitHub. Add it from there.` */
  why: string;
};

/** A repo the app's installation reaches. */
export type HostAppRepo = {
  description?: string;
  private: boolean;
  /** When it last changed, as the host gave it. */
  pushedAt?: string;
  /** fleetd's name for it: `git.cafe/acme/shop`. */
  repo: string;
  /** What to clone it from. */
  url: string;
};

export type HostAppRepoCheckInput = {
  /** fleetd's name for it (`git.cafe/acme/shop`). */
  repo: string;
};

export type HostAppRepoCheckOutput = {
  next?: string;
  repo: HostAppRepo;
  truncated?: boolean;
};

export type HostAppReposInput = {
  host: HostAppHost;
};

export type HostAppReposOutput = {
  next?: string;
  /** Why the repos couldn't be listed, in a line; the lists are then empty. */
  problem?: string;
  /** Repos the installation reaches that can't be added. */
  refused: HostAppRefused[];
  /** Repos to add, by name. */
  repos: HostAppRepo[];
  truncated?: boolean;
};

/** A branch rule fleetd can't satisfy, which holds every pull request into the branch. */
export type HostAppRule = {
  /** The host's own name of the setting: `requireLastPushApproval`. */
  rule: string;
  /** The ruleset that has it. */
  ruleset: string;
  /** In a line a person can act on. */
  said: string;
};

export type HostAppRulesInput = {
  /** Absent: the repo's default branch. */
  branch?: string;
  /** fleetd's name for it (`origin.cursor.com/acme/shop`). */
  repo: string;
};

export type HostAppRulesOutput = {
  /** Rules on the branch that hold every pull request fleetd merges; none on a host without such rules. */
  blocking: HostAppRule[];
  branch: string;
  next?: string;
  repo: string;
  /** What to change on the host, in a line; absent when nothing is. */
  said?: string;
  trainRule: HostAppTrainRule;
  truncated?: boolean;
};

/**
 * `setup`: its key is kept and no installation is connected. `connected`: tokens are made. `disconnecting`: access is
 * cut and the host still shows the installation.
 */
export type HostAppState = "setup" | "connected" | "disconnecting";

/** What the last Test said. */
export type HostAppTest = {
  at: Timestamp;
  ok: boolean;
  /** In a line a person can act on. */
  said: string;
};

export type HostAppTestInput = {
  host: HostAppHost;
};

export type HostAppTestOutput = {
  app: HostApp;
  next?: string;
  truncated?: boolean;
};

/**
 * Whether the branch requires the check `fleetd/train` from this app, so that only the merge train merges into it.
 * `missing`: nothing stops a merge around the train.
 */
export type HostAppTrainRule = "required" | "missing";

/** A value to enter on the host's page. */
export type HostAppValue = {
  /** The host's own label of the field. */
  label: string;
  value: string;
};

/**
 * Whether a machine can host one kind of session, and why, in plain words: "Chrome 131 at /usr/bin/google-chrome",
 * "Android SDK at ~/Android/Sdk, but no /dev/kvm".
 */
export type HostCheck = {
  detail: string;
  /**
   * The command that clears what stands in the way, for a person to run in a terminal on the machine
   * (`sudo apt-get install -y xvfb`). Absent where none does, and from a node before it.
   */
  fix?: string;
  host: SessionHost;
  /**
   * Minutes without a command before a screen of this kind ends: 30, the agents' Mac's 5. Absent from a node before
   * it.
   */
  idleMinutes?: number;
  /** Why it can't, as a word the app acts on. Absent while it can, and from a node before it. */
  off?: HostOff;
  ready: boolean;
  /** `ios` on the agents' Mac: the simulators a person may start there (`screen_open` kind ios), and its budget. */
  sims?: SimModels;
};

/** Why a machine can't host a kind of screen. */
export type KnownHostOff = "off" | "unsupported" | "missing" | "installing" | "failed";
/** KnownHostOff, or a value from a newer hub. */
export type HostOff = KnownHostOff | (string & {});

/** One thing in flight on the hub. */
export type HubBusyItem = {
  kind: HubBusyKind;
  /** Where it runs, when on one machine. */
  machineId?: MachineId;
  projectRef?: ProjectRef;
  /** When it started. */
  since?: Timestamp;
  /** What it is, for a person: "T19 writing app-main in fleetd (12 m)". */
  text: string;
};

export type KnownHubBusyKind = "agent" | "lead" | "train" | "approval" | "clone";
/** KnownHubBusyKind, or a value from a newer hub. */
export type HubBusyKind = KnownHubBusyKind | (string & {});

/**
 * The release channel a hub's build follows: edge when its version contains "-edge." (or "-nightly.", edge's name
 * until D203), stable otherwise.
 */
export type KnownHubChannel = "stable" | "edge";
/** KnownHubChannel, or a value from a newer hub. */
export type HubChannel = KnownHubChannel | (string & {});

export type HubEvent = {
  at: Timestamp;
  attention?: Attention;
  /** At most 2 KB of JSON; the hub trims before emitting. */
  data?: unknown;
  machineId?: MachineId;
  projectId?: ProjectId;
  /** Hub-global and monotonic. */
  seq: EventSeq;
  /** Plain language. */
  summary: string;
  threadId?: ThreadId;
  type: HubEventType;
};

export type KnownHubEventType =
  | "machine.online"
  | "machine.offline"
  | "machine.degraded"
  | "thread.started"
  | "thread.completed"
  | "thread.failed"
  | "thread.interrupted"
  | "thread.usage_limited"
  | "wake.fired"
  | "workstream.created"
  | "workstream.state"
  | "decision.recorded"
  | "lead.started"
  | "lead.woken"
  | "task.started"
  | "task.completed"
  | "task.failed"
  | "task.cancelled"
  | "steer.withdrawn"
  | "machine.slept"
  | "machine.linked"
  | "machine.hosts"
  | "machine.guard"
  | "machine.claude_login"
  | "machine.recovery_paused"
  | "machine.removed"
  | "machine.down"
  | "machine.back"
  | "thread.orphaned"
  | "project.removed"
  | "project.added"
  | "project.access"
  | "project.clone_progress"
  | "project.add_failed"
  | "project.fetch_failed"
  | "project.settings"
  | "project.erased"
  | "thread.waiting"
  | "wake.missed"
  | "write.delivered"
  | "write.expired"
  | "write.waiting"
  | "workstream.running"
  | "request.opened"
  | "request.updated"
  | "decision.retired"
  | "task.queued"
  | "task.running"
  | "task.kept"
  | "agents.cap"
  | "workstream.done"
  | "review.verdict"
  | "review.choice"
  | "review.cause_sent"
  | "change.queued"
  | "change.held"
  | "change.ready"
  | "change.needs_rebase"
  | "change.ci_failed"
  | "pr.merged"
  | "pr.merged_outside"
  | "change.refused"
  | "usage.breaker"
  | "usage.resumed"
  | "usage.key_fallback"
  | "doctor.changed"
  | "pair.wrong_codes"
  | "key.paired"
  | "prompt.changed"
  | "prompt.default_changed"
  | "agent.messaged"
  | "agent.message_updated"
  | "steer.queued"
  | "steer.delivered"
  | "steer.acknowledged"
  | "steer.unacknowledged"
  | "steer.failed"
  | "plan.changed"
  | "plan.verified"
  | "change.state"
  | "change.thread"
  | "ci.main"
  | "source.stale"
  | "source.fresh"
  | "chat.activity"
  | "chat.message"
  | "chat.waiting"
  | "app.presence"
  | "repo.advanced"
  | "work.claimed"
  | "work.ended"
  | "work.landed"
  | "memory.changed"
  | "memory.private_session"
  | "memory.refresh"
  | "automation.changed"
  | "automation.run"
  | "checklist.changed"
  | "skills.changed"
  | "ai_picks.changed"
  | "ai_models.changed"
  | "ai_connections.changed"
  | "tool_options.changed"
  | "artifacts.changed"
  | "browser.session"
  | "screen.wait"
  | "people.changed"
  | "sidebar.order"
  | "chat.pins"
  | "chat.reads"
  | "chat.sections"
  | "inbox.changed"
  | "chat.message_pins"
  | "chat.mention"
  | "machine_add.step"
  | "mcp.oauth"
  | "hub.update"
  | "vault.changed"
  | "vault.used"
  | "personal_computer.changed";
/** KnownHubEventType, or a value from a newer hub. */
export type HubEventType = KnownHubEventType | (string & {});

/** Which folder of the hub's home a carried file belongs to: `recordings` is `browser/`, the others their own name. */
export type HubExportArea = "attachments" | "recordings" | "memory" | "skills" | "prompts";

/** A BLOB in a row of a hub's export. */
export type HubExportBytes = {
  /** Standard base64. */
  $bytes: string;
};

/** A file of the hub's home in a hub's export. */
export type HubExportFile = {
  bytes: number;
  /** When the file last changed, which is when a memory or a skill says it was last written. Absent: when it is imported. */
  modifiedAt?: Timestamp;
  /** Its path inside its area's folder, with `/` between its parts. */
  name: string;
  /** The entry that holds it: `files/<n>`. */
  path: string;
  /** Of the file's bytes, in hex. */
  sha256: string;
};

/** One area's files in a hub's export. */
export type HubExportFiles = {
  area: HubExportArea;
  files: HubExportFile[];
};

/**
 * The first entry of a hub's export (`fleetd-export.json`): what a reader needs before the rest. The file is one
 * uncompressed tar, read front to back: this header, each table's rows (`tables/<table>/<n>.jsonl.gz`, one
 * HubExportRow a line), the hub's files (`files/<n>`), then HubExportManifest (`manifest.json`) and the manifest's
 * SHA-256 in hex (`manifest.sha256`).
 */
export type HubExportHeader = {
  /** When the export's snapshot of the hub was taken. */
  createdAt: Timestamp;
  /** The fleetd version that wrote it. */
  fleetd: string;
  /** Always `fleetd-export`. */
  format: string;
  /** The key its secrets are sealed under, wrapped under the passphrase. Absent: it carries no secrets. */
  secrets?: HubExportSecrets;
  /** The format's version, 1 today. A reader refuses a version newer than it knows and says to update fleetd. */
  version: number;
};

/** How an export's passphrase becomes a key: scrypt. */
export type HubExportKdf = {
  N: number;
  /** Always `scrypt`. */
  alg: string;
  p: number;
  r: number;
  /** 16 random bytes, base64. */
  salt: string;
};

/** A machine the exported hub had. Machines aren't carried: each joins the new hub again under its id. */
export type HubExportMachine = {
  machineId: MachineId;
  name: string;
};

/**
 * What a hub's export holds (`manifest.json`, after everything it names): every part with its size and checksum. A
 * reader checks them all, and the manifest against `manifest.sha256`, before it changes anything.
 */
export type HubExportManifest = {
  createdAt: Timestamp;
  /** The carried files of the hub's home, by area. */
  files: HubExportFiles[];
  /** The fleetd version that wrote it. */
  fleetd: string;
  /** Always `fleetd-export`. */
  format: string;
  /** The header entry. */
  header: HubExportPart;
  /** Set when the workspace's database was damaged: what couldn't be read and isn't in the file, a line each. */
  incomplete?: string[];
  /** The machines to join again. */
  machines: HubExportMachine[];
  /** One of a move's two files: `core`, which its `history` follows into the open team. Absent: the whole workspace. */
  part?: "core" | "history";
  /**
   * The hub migrations the rows are at, in the order fleetd runs them. A reader that lacks one refuses the file and
   * says to update fleetd; it runs the ones it has after them.
   */
  schema: HubExportMigration[];
  /** True when the export was written without secrets: the tables that hold them aren't in it. */
  secretsLeftOut?: boolean;
  /** One per carried table, a table with no rows too. */
  tables: HubExportTable[];
  version: number;
};

/** A hub migration, as `migrations_applied` records it. */
export type HubExportMigration = {
  name: string;
  /** Of the migration's SQL, in hex. */
  sha256: string;
};

/** An entry of a hub's export under the manifest's checksum. */
export type HubExportPart = {
  bytes: number;
  path: string;
  /** Of the entry's bytes, in hex. */
  sha256: string;
};

/** A row of a carried table: each column by its name. */
export type HubExportRow = Record<string, HubExportValue>;

/**
 * A secret in a row of a hub's export, in place of a value the hub held sealed to its own key: sealed under the
 * export's key (HubExportSecrets), never in the clear.
 */
export type HubExportSealed = {
  /** Standard base64. */
  $sealed: string;
};

/** The export's own key, as the header keeps it. */
export type HubExportSecrets = {
  kdf: HubExportKdf;
  /** The 32-byte key under AES-256-GCM with the passphrase's key: nonce, ciphertext and tag, base64. */
  wrapped: string;
};

/** One table's rows in a hub's export. */
export type HubExportTable = {
  /** The table's columns, as each row names them. */
  columns: string[];
  name: string;
  parts: HubExportTablePart[];
  rows: number;
  /** The table's AUTOINCREMENT counter, so the numbers the new hub gives go on after it. */
  sequence?: number;
};

/** One part of a table's rows: gzip of one JSON object a line. */
export type HubExportTablePart = {
  bytes: number;
  path: string;
  rows: number;
  /** Of the part's bytes as stored, in hex. */
  sha256: string;
};

/** A database value in a row of a hub's export: NULL, INTEGER or REAL, TEXT, a BLOB, or a secret. */
export type HubExportValue = null | number | string | HubExportBytes | HubExportSealed;

export type HubInfoInput = {
  /** Only what runs on this machine (before restarting its node); absent: everything. */
  machineId?: MachineId;
};

export type HubInfoOutput = {
  /**
   * The caller's key holds Admin on every machine, so it may change the fleet and machine caps. Absent from a hub
   * before this, which leaves an app to try.
   */
  admin?: boolean;
  /**
   * The hub's own X25519 key, standard base64: what a key the hub keeps (the push relay's) is sealed to
   * (`crypto_box_seal`). Absent from older hubs.
   */
  boxPubKey?: string;
  /** Empty when nothing is in flight. A restart interrupts each item. */
  busy: HubBusyItem[];
  /** Absent for a local build. */
  channel?: HubChannel;
  /** The caller's Inbox (Settings, General, Experimental) is on: inbox_set. */
  inbox?: true;
  /**
   * The contract's tools this hub doesn't serve, by name (fleetd cloud's self-update, restart, doctor, setup and
   * SSH machine add): the apps hide their controls. Absent: it serves every one, as every self-run hub does. An app
   * ignores a name it doesn't know.
   */
  leftOut?: string[];
  /**
   * A hash of the OS's id for the hub's computer, as nodes give theirs: the app on that computer knows it runs the
   * hub. Absent where the OS gives none, and from older hubs.
   */
  machineFingerprint?: string;
  /** The person the caller's human key belongs to. Absent for an agent key, and from a hub before people. */
  me?: Person;
  next?: string;
  /** How many people the hub has, removed ones left out. Absent from a hub before people. */
  people?: number;
  protocol: number;
  startedAt?: Timestamp;
  truncated?: boolean;
  /** The hub's fleetd version, as `fleetd --version` prints it. "0.0.0" for a local build. */
  version: string;
};

/** Move to the cloud (hub_move_*): where this hub's move into a fleetd cloud team stands, and its pause. */
export type HubMove = {
  /** While uploading: the bytes fleetd cloud has of the hub's export. */
  bytes?: number;
  failure?: HubMoveFailure;
  /** This hub's machines, each rejoining the cloud team by itself once the import is done. */
  machines: HubMoveMachine[];
  paused?: HubMovePaused;
  phase: HubMovePhase;
  progress?: HubMoveProgress;
  /** Done: what fleetd cloud's import left out, a line each. */
  skipped?: string[];
  /** The cloud team it moves or moved into, by name. */
  team?: string;
  /** While uploading: the export's size. */
  totalBytes?: number;
  /** That team's address. */
  url?: string;
};

export type HubMoveCancelInput = { [key: string]: unknown };

/** Why a move stopped, in plain words, and the one way forward. Nothing changed on either side. */
export type HubMoveFailure = {
  fix: string;
  message: string;
  reason: HubMoveReason;
};

export type HubMoveMachine = {
  machineId: MachineId;
  name: string;
  state: HubMoveMachineState;
  /** What holds it up, in plain words: an older fleetd being updated, a rejoin the team refused. */
  why?: string;
};

/**
 * waiting: not handed over yet; offline: rejoins when it's back online; updating: its fleetd is too old to move by
 * itself, so it updates first; rejoining: it has the team's address and code; joined: it is the team's.
 */
export type KnownHubMoveMachineState = "waiting" | "offline" | "updating" | "rejoining" | "joined";
/** KnownHubMoveMachineState, or a value from a newer hub. */
export type HubMoveMachineState = KnownHubMoveMachineState | (string & {});

export type HubMoveOutput = {
  move: HubMove;
};

/**
 * This hub's leads, agents and automations wait: it moved (or is moving) to fleetd cloud. Its data stays;
 * hub_move_resume lifts it.
 */
export type HubMovePaused = {
  since: Timestamp;
  team: string;
  url: string;
};

export type HubMovePhase = "idle" | "packing" | "uploading" | "loading" | "done" | "failed";

/** How far the move's step is: `done` of `total`, in tables, bytes or rows as its step counts. */
export type HubMoveProgress = {
  done: number;
  step: HubMoveStep;
  total: number;
};

/**
 * rows: packing the tables (done and total count tables); files: packing the files (bytes); upload: sending the pack to
 * fleetd cloud (bytes); checking, staging, loading, finishing: fleetd cloud's import, as it says (loading counts rows,
 * the others bytes).
 */
export type KnownHubMoveStep = "rows" | "files" | "upload" | "checking" | "staging" | "loading" | "finishing";
/** KnownHubMoveStep, or a value from a newer hub. */
export type HubMoveStep = KnownHubMoveStep | (string & {});

export type KnownHubMoveReason =
  | "offline"
  | "signed_out"
  | "refused"
  | "not_empty"
  | "too_large"
  | "newer"
  | "vault_locked"
  | "cancelled"
  | "restarted"
  | "failed";
/** KnownHubMoveReason, or a value from a newer hub. */
export type HubMoveReason = KnownHubMoveReason | (string & {});

export type HubMoveResumeInput = { [key: string]: unknown };

export type HubMoveStartInput = {
  /** A device key of an owner of the team: the move uses it, kept sealed to this hub until every machine has rejoined, then forgotten. */
  key: string;
  /** The team's name, as the move shows it. */
  team: string;
  /** The team's address: https://<team>.<cloud domain>. */
  url: string;
};

export type HubMoveStatusInput = { [key: string]: unknown };

export type HubRestartInput = { [key: string]: unknown };

export type HubRestartOutput = {
  /**
   * The leads that start again on the current lead profile once the hub is back and each is idle: those whose
   * profile changed since their session started.
   */
  leads: number;
  next?: string;
  truncated?: boolean;
};

/**
 * What a person may do on the hub. Owners and admins invite people, change roles and change hub-wide settings;
 * members work in projects. Each device is still capped by its own grants.
 */
export type KnownHubRole = "owner" | "admin" | "member";
/** KnownHubRole, or a value from a newer hub. */
export type HubRole = KnownHubRole | (string & {});

export type HubSetupStep = {
  /** The deciding check fails, rather than warns: with `look`, something can't work until it's fixed. */
  failing?: boolean;
  /** What comes back from the provider, entered where the step says (`place`). */
  fields?: SetupField[];
  /** What happens after the fields are saved. */
  fieldsNote?: string;
  /** The deciding check's fix, when a command fixes it. */
  fix?: DoctorFix;
  group: SetupGroup;
  id: SetupStepId;
  need: SetupNeed;
  parts: SetupPart[];
  /**
   * Where in the app the fields are saved, a Hub page of the app's Settings ("github"), where the terminal can't seal
   * them.
   */
  place?: string;
  /** What its checks say now: the deciding one's message. */
  said?: string;
  status: SetupStatus;
  /** What Test does, in a few words. */
  test?: string;
  title: string;
  /** The way in use, where a step has several: the one done, else the one that wants a look. */
  way?: string;
  /** The ways to complete it; one is enough. */
  ways: SetupWay[];
  /** Why it matters, in one line. */
  why: string;
};

/**
 * What an update looks like from the hub row: the `hub.update` event's data, sent whenever its state or a machine's
 * changes, and the app snapshot's `update`, so an app that reconnects after the hub's restart reads it at once. The
 * update going on, or the last one; hub_update_status reads it in full.
 */
export type HubUpdateData = {
  /** Started by itself (automatic updates). Absent otherwise. */
  auto?: boolean;
  /** When every part had its result; absent while `updating`. */
  finishedAt?: Timestamp;
  /** The build the hub ran when the update started. */
  from: string;
  /**
   * The hub's own part: `restarting` while the hub restarts onto the new build (the apps' sockets close with
   * `APP_CLOSE_RESTART`, 1001), `done` once it runs it.
   */
  hub: UpdateState;
  /** Each machine's node, by name: `restarting` while it restarts, `done` once it is back on the new build. */
  machines: HubUpdateMachine[];
  /** With `failed` or `put_back`: what happened, in one sentence (the hub's, or the machine's that missed the build). */
  message?: string;
  /** Machines past `machines`, not named here. */
  moreMachines?: number;
  /** The run's id, as hub_update_status names it. */
  runId: string;
  startedAt: Timestamp;
  state: HubUpdatePhase;
  /** The build it updates to; absent until the hub read the channel. */
  to?: string;
};

export type HubUpdateInput = {
  /** Absent: the channel the hub's build came from. */
  channel?: HubChannel;
  /** Retry this machine of the last run, whose hub updated: its node, then its Claude Code. */
  machine?: MachineId;
  /** Update now: nodes restart without waiting for what runs on them. */
  now?: boolean;
  /**
   * Start over: ends the run going on, once the hub has its result (never while the hub restarts), with every part
   * left skipped, and starts a new one.
   */
  startOver?: boolean;
};

/** One machine's node in [`HubUpdateData`]. */
export type HubUpdateMachine = {
  machineId: MachineId;
  name: string;
  state: UpdateState;
};

export type HubUpdateOutput = {
  /**
   * With `settings.auto`: when the build that is ready installs by itself, 10 minutes after the last update started
   * at the earliest. Absent when nothing is ready, or automatic updates are off.
   */
  autoAt?: Timestamp;
  /**
   * With `settings.auto`: the build ready that automatic updates skip, as the hub didn't come up healthy on it and
   * it was put back; a newer build installs as usual, and Update still installs this one.
   */
  autoSkips?: string;
  /**
   * The last automatic update that finished, kept apart from `run`: a person's update after it doesn't hide it.
   * Absent until one has finished.
   */
  lastAuto?: LastAutoUpdate;
  /**
   * True when the run isn't finished but nothing in the hub drives it any more: it won't change again, and Update
   * starts a new one. Absent otherwise.
   */
  leftOver?: boolean;
  next?: string;
  /** With `settings.auto`: when the hub next looks at the channel for a newer build (every 2 minutes). */
  nextCheck?: Timestamp;
  /**
   * The channel's newest build, already downloaded and checked on the hub (and fetched by its nodes), so an update
   * only swaps and restarts: what "fleetd <version> is ready" names. Absent when there is none newer.
   */
  ready?: string;
  /** The update going now or the last one; absent when the hub never updated itself. */
  run?: UpdateRun;
  /** The hub's update settings. */
  settings?: UpdateSettings;
  /**
   * With `settings.auto`: why automatic updates hold back now, in one sentence (the hub runs a local build, the
   * build ready was put back, the last look at the channel failed). Absent while nothing holds them back.
   */
  skipReason?: string;
  truncated?: boolean;
};

/** An update as the hub row says it. */
export type KnownHubUpdatePhase = "updating" | "updated" | "put_back" | "failed" | "current";
/** KnownHubUpdatePhase, or a value from a newer hub. */
export type HubUpdatePhase = KnownHubUpdatePhase | (string & {});

export type HubUpdateSettingsInput = {
  /**
   * Updates install by themselves as soon as a build is ready, at most one in 10 minutes: builds that come out within
   * 10 minutes of the last update install once, as the newest, at the end of those 10 minutes. Off by default.
   */
  auto?: boolean;
  /** How long a node waits at most for what its restart would cut off, in minutes, 0 to 240; 0 doesn't wait. */
  drainMinutes?: number;
  /** Which builds the hub takes: Fast (each build in its rollout stage) or Steady (builds out 2 days, never halted). */
  speed?: UpdateSpeed;
};

export type HubUpdateStatusInput = { [key: string]: unknown };

/** One human request, as stored and as every client shows it. */
export type HumanRequest = {
  answeredAt?: Timestamp;
  /** "human:<device>". */
  answeredBy?: string;
  /** The person who answered it: approved or denied it, or entered the secret. Absent from a hub before people. */
  answeredByPerson?: PersonRef;
  createdAt: Timestamp;
  /**
   * What happened, in one line: "fingerprint ab12cd34", "exit 0 on devbox, approved by human:desk", or why it did
   * not run (and so is open again).
   */
  evidence?: string;
  /**
   * An approval that ran: its exit code (absent when a signal or the timeout ended it) and the end of its output,
   * with every injected secret value scrubbed.
   */
  exitCode?: number;
  /** An approved command: when its result came back (ran or failed), so a client can say how long it took. */
  finishedAt?: Timestamp;
  /**
   * An open request, as requests_list serves it: the person it waits on (its order's starter, else the person the lead
   * was answering, else the hub's owner). Absent from an older hub.
   */
  for?: PersonRef;
  /** approval of a gated run: exactly the bytes the node runs. */
  gated?: GatedRunSpec;
  /** Approval for a running writer on a verified linked computer, never also gated. */
  taskGated?: TaskGatedRunSpec;
  kind: RequestKind;
  outputTail?: string;
  /** approval of a session's tool prompt, instead of a gated run. */
  permission?: ToolPermission;
  projectRef: ProjectRef;
  /**
   * approval of a project's purchase (purchase_request), instead of a gated run: approving it lets the project's node fill
   * its card into that checkout once. Only a person answers it, in every approval mode.
   */
  purchase?: Purchase;
  requestId: ChatRequestId;
  /** secret only. */
  secret?: SecretRequest;
  /**
   * A project's secure input (request_secure_input): on a secret, what the person types and where it fills (its sink
   * is `fill:`); on an approval, a 1Password field the project's node fills once approved.
   */
  secureInput?: SecureInput;
  state: RequestState;
  /** One line on why the lead needs it. */
  text: string;
  workstreamId?: WorkstreamId;
};

/** The minutes chart's series, at most five, in this fixed order bottom up. */
export type HumanSource = "app" | "chat" | "reviews" | "sessions" | "other";

/** The person's minutes per merged PR: a ratio of period totals, from what fleetd sees. */
export type HumanTile = {
  /** The low bound: the union of the credits alone, with no bridging. */
  lowMs: number;
  /**
   * Visible minutes on outside work over `outside` + `direct` landed changes. Always a bare minimum: fleetd
   * sees almost none of that work.
   */
  outsidePerPrMs?: number;
  outsidePrs: number;
  outsideTotalMs: number;
  /** Minutes on fleetd work over its landed changes (`train` + `fleetd_by_hand`); absent when there are none. */
  perPrMs?: number;
  previousPerPrMs?: number;
  prs: number;
  spark: SparkPoint[];
  /** The estimate: touches' credits, bridged into sessions where under 5 minutes apart, as a union. */
  totalMs: number;
};

export type HumanWait = {
  longest?: LongestWait;
  n: number;
  totalMs: number;
};

/** The colors an icon's field comes in. */
export type KnownIconColor =
  | "fleet"
  | "sky"
  | "teal"
  | "mint"
  | "lime"
  | "sun"
  | "ember"
  | "rose"
  | "plum"
  | "lilac"
  | "sand"
  | "graphite";
/** KnownIconColor, or a value from a newer hub. */
export type IconColor = KnownIconColor | (string & {});

/** The beings' faces, each named for its mood's look. */
export type KnownIconFace = "mo" | "wee" | "peep" | "nap" | "cy" | "wink" | "joy" | "huh" | "wow";
/** KnownIconFace, or a value from a newer hub. */
export type IconFace = KnownIconFace | (string & {});

/** One answer to an inbox item, or its dismissal. The server keeps it some seconds, in which `inbox_undo` takes it back, and then sends it. */
export type InboxAnswerInput = {
  /** From attachment_put. */
  attachments?: AttachmentId[];
  /** Where it is answered. Absent means the app. */
  client?: ChatClient;
  /** The same one again gives the same result, also once the answer went out: it reaches the bot once. */
  clientRequestId: string;
  /** Put the item away unanswered: every kind can be. In place of `text` and `attachments`. */
  dismiss?: true;
  /** The item's `id`. */
  id: string;
  projectRef: ProjectRef;
  /** The answer to a question, a button's label or the person's own words. */
  text?: string;
  /** As chat_send's. */
  tz?: string;
};

export type InboxAnswerOutput = {
  /** Absent: it went out already. */
  held?: InboxHeld;
  next?: string;
  truncated?: boolean;
};

/** `inbox.changed`: whose inbox, and in which bot. */
export type InboxChangedData = {
  personId: PersonId;
  /** The bot whose list changed. Absent: the switch did. */
  projectRef?: ProjectRef;
};

/** An answer the server still holds. */
export type InboxHeld = {
  attachments?: AttachmentRef[];
  /** Who gave it. */
  by?: PersonRef;
  /** Only on the answering person's devices. Pass it back to Undo. */
  clientRequestId?: string;
  dismiss?: true;
  text?: string;
  /** When it goes out; until then it can be undone. */
  until: Timestamp;
};

/** One thing that waits for the caller in a bot's chat. */
export type InboxItem = {
  at: Timestamp;
  /** Something went wrong: a failure, or a question the bot marked as being about one. */
  failed?: true;
  /** An answer on its way. Absent: the item waits. */
  held?: InboxHeld;
  /** Stable; what inbox_answer and inbox_undo take. */
  id: string;
  /** The order it is about, when that is certain. */
  job?: ChatJob;
  kind: InboxItemKind;
  /** One line more, when the message says more than its question. */
  line?: string;
  /** A card: the message that shows it. */
  message?: ChatMessage;
  messageId?: ChatMessageId;
  options?: string[];
  /** The bubble of `messageId` that asks. */
  part?: number;
  /** A screen: the browser that asks to be taken over. */
  sessionId?: BrowserSessionId;
  /** The question in full; for a failure, what went wrong. */
  text: string;
};

/**
 * What an inbox item is: a question of the bot, answered in words or by a button; a card (a secret, a sign-in, an
 * approval, an import or a Connect card), which has its own calls; a browser an agent asked a person to take over; or
 * a failure, where the bot can't go on until the person acts.
 */
export type KnownInboxItemKind = "question" | "card" | "screen" | "failure";
/** KnownInboxItemKind, or a value from a newer hub. */
export type InboxItemKind = KnownInboxItemKind | (string & {});

export type InboxListInput = {
  projectRef: ProjectRef;
};

export type InboxListOutput = {
  /** Oldest first, all of them. */
  items: InboxItem[];
  next?: string;
  truncated?: boolean;
};

export type InboxSetInput = {
  on: boolean;
};

export type InboxSetOutput = {
  next?: string;
  on: boolean;
  truncated?: boolean;
};

export type InboxUndoInput = {
  /** The held answer to undo. */
  clientRequestId: string;
  id: string;
  projectRef: ProjectRef;
};

export type InboxUndoOutput = {
  attachments?: AttachmentRef[];
  dismiss?: true;
  next?: string;
  /** The words back, for the field they were typed in. */
  text?: string;
  truncated?: boolean;
};

export type Insight = {
  /**
   * The same numbers for the compare period. Present on every insight when a compare period was asked for,
   * also when the rule fired in only one of the two.
   */
  compare?: InsightNumber[];
  /** Which periods the rule fired in, with a compare period. */
  firedIn?: FiredIn;
  message: string;
  /** The numbers the message was built from (durations in ms). */
  numbers: InsightNumber[];
  rule: InsightRule;
  /** At most 200; `time_spans { rule }` lists them all. */
  spanIds: number[];
};

export type InsightNumber = {
  name: string;
  value: number;
};

export type KnownInsightRule = "full_suite_repeat" | "repeat_no_change" | "slow_commands";
/** KnownInsightRule, or a value from a newer hub. */
export type InsightRule = KnownInsightRule | (string & {});

export type KnownIntakeChannel = "app" | "mcp" | "lead" | "automation" | "train" | "issue";
/** KnownIntakeChannel, or a value from a newer hub. */
export type IntakeChannel = KnownIntakeChannel | (string & {});

/**
 * Something an order or note points at: a file of the project, another order, or a PR. The hub renders these into
 * the lead's wake as a "References:" block.
 */
export type IntakeRef = {
  kind: "file";
  path: string;
} | {
  kind: "order";
  workstreamId: WorkstreamId;
} | {
  kind: "pr";
  url: GitHubPrUrl;
};

/** A single-use pairing code bound to a person, valid for 7 days. The code itself is shown once, at creation. */
export type Invite = {
  createdAt: Timestamp;
  /** Who created it; absent for `fleetd invite` on the hub machine. */
  createdBy?: PersonRef;
  expiresAt: Timestamp;
  inviteId: InviteId;
  /** Whom the device that redeems it belongs to. */
  person: PersonRef;
  revokedAt?: Timestamp;
  state: InviteState;
  usedAt?: Timestamp;
};

export type InviteCreateInput = {
  name?: string;
  personId?: PersonId;
  role?: HubRole;
  /** What the inviter's app calls this workspace: the opened invite says it before the person joins. */
  workspace?: string;
};

export type InviteCreateOutput = {
  /** `XXXX-XXXX`: entered in the app's pairing screen with the hub address. */
  code: string;
  hubUrl: string;
  invite: Invite;
  /** `fleetd://pair?hub=…&code=…`. */
  link: string;
  next?: string;
  truncated?: boolean;
};

export type InviteId = string;

export type InviteRevokeInput = {
  inviteId: InviteId;
};

export type InviteRevokeOutput = {
  invite: Invite;
  next?: string;
  truncated?: boolean;
};

export type KnownInviteState = "expired" | "revoked" | "open" | "used";
/** KnownInviteState, or a value from a newer hub. */
export type InviteState = KnownInviteState | (string & {});

export type IosHealth = {
  /** The command a person runs to fix it, when there is one. */
  fix?: string;
  /** Plain words: the runtime and device sessions use, or what is wrong. */
  message: string;
  state: IosState;
};

/** Where a node's iOS sessions stand, for the doctor. */
export type KnownIosState = "ready" | "wanted" | "preparing" | "unavailable";
/** KnownIosState, or a value from a newer hub. */
export type IosState = KnownIosState | (string & {});

export type KeptWorktree = {
  /** The machine it is on. */
  machineId: MachineId;
  /** Where it is on that machine. */
  path: string;
  /** Its task's title. */
  title: string;
  /** What only it holds: "uncommitted changes", "2 unpushed commits". */
  unsaved: string;
};

export type KeyAction = "down" | "up";

/** "human": a person's device, such as the desktop app. What it answers is recorded as the human's. */
export type KeyKind = "agent" | "human";

export type KindTotal = {
  kind: SpanKind;
  ms: number;
  n: number;
};

/** How a commit reached a base branch. */
export type LandingRoute = "train" | "pr_outside" | "direct_push";

export type LaneStatus =
  | "queued"
  | "starting"
  | "working"
  | "stalled"
  | "idle"
  | "done"
  | "failed"
  | "cancelled"
  | "waiting"
  | "parked";

/** How an automatic update went. */
export type LastAutoUpdate = {
  /** When it started. */
  at: Timestamp;
  /** What didn't go, in one sentence: the hub's failure, or the first machine that didn't update and why. */
  message?: string;
  result: AutoUpdateResult;
  /** The build it moved to; absent when it never got that far. */
  to?: string;
};

/** The project's latest merge, as the train recorded it. */
export type LastMerged = {
  /** When the train merged it. */
  at: Timestamp;
  prNumber?: number;
  prUrl?: string;
  /** The work's own title (its writer task's), not the PR's branch. */
  title: string;
};

export type Lead = {
  lastWakeAt?: Timestamp;
  /** M4: the lead thread hit a usage limit; derived from the usage layer when read. */
  parked?: UsageParked;
  projectRef: ProjectRef;
  /** Bumped by each `lead_start {fresh}`. */
  sessionGeneration: number;
  startedAt: Timestamp;
  state: LeadState;
  /** The current lead thread on the project's machine; earlier ones stay on the node as history. */
  threadId: ThreadId;
};

export type LeadStartInput = {
  /** Start a fresh lead thread from the current digest (sessionGeneration goes up); the old one stays as history. */
  fresh?: boolean;
  machineId: MachineId;
  projectId: ProjectId;
};

export type LeadStartOutput = {
  lastWakeAt?: Timestamp;
  next?: string;
  /** M4: the lead thread hit a usage limit; derived from the usage layer when read. */
  parked?: UsageParked;
  projectRef: ProjectRef;
  /** Bumped by each `lead_start {fresh}`. */
  sessionGeneration: number;
  startedAt: Timestamp;
  state: LeadState;
  /** The current lead thread on the project's machine; earlier ones stay on the node as history. */
  threadId: ThreadId;
  truncated?: boolean;
};

export type LeadState = "starting" | "idle" | "working" | "stalled" | "stopped";

/**
 * Hub -> app on the live subscription. Board lanes at most 1/s, focus lanes and text at most 4/s; machines at most
 * every 5 s and slots at most 1/s, each only when changed. A slow link skips frames (latest wins), never queues them.
 */
export type LiveFrame = {
  /** The hub's clock; the app derives its skew from it. */
  at: Timestamp;
  /** The first frame after a (re)subscribe: every lane in scope. Lanes not in a full frame are gone. */
  full: boolean;
  lanes: LiveLane[];
  /** Present when any machine changed (always in a full frame). */
  machines?: MachineLive[];
  /** Present when the slot board changed (always in a full frame, once the hub runs slots). */
  slots?: SlotState;
  /** Focus only. */
  text?: LiveText[];
};

/** One lane's live values. In a frame that is not `full`, only lanes that changed are sent. */
export type LiveLane = {
  /** Absent: nothing to say (no run active, or no recent model output; the UI says no more than the status). */
  activity?: ActivityNow;
  laneId: string;
  /** Absent: unchanged since the last frame (always present in a `full` frame for lanes that have one). */
  spark?: Spark;
  status: LaneStatus;
  tokens?: Tokens;
};

/**
 * Streamed assistant text of the focused order's lanes and lead: append to `message_id`'s text. The complete
 * message replaces it when the thread tail is refetched.
 */
export type LiveText = {
  append: string;
  laneId: string;
  messageId: string;
};

export type LocalDate = string;

/** A login's field. */
export type LoginField = "username" | "password" | "notes" | "totp";

/** Read from the runner's login kind, never from credentials. */
export type LoginKind = "subscription" | "api_key" | "custom_base_url" | "unknown";

/** One claude.ai usage window, as claude's `rate_limit_event` last reported it. */
export type LoginLimit = {
  account?: string;
  /** claude's own name for the window, e.g. "five_hour", "seven_day". */
  limitType: string;
  /** When claude reported it; absent from older nodes. Without it a reading's age is unknown. */
  observedAt?: Timestamp;
  resetsAt?: Timestamp;
  /** allowed, allowed_warning or rejected. */
  status: string;
  /** 0 to 1 as claude sends it; absent when it sent none. */
  utilization?: number;
};

/** A login's sealed fields. In `vault_save` for an existing item, an absent field is kept and an empty one cleared. */
export type LoginSecret = {
  notes?: string;
  password?: string;
  /** An `otpauth://` URI or a base32 seed. */
  totp?: string;
  username?: string;
};

export type LongestWait = {
  /** The secret's key, or the tool for a permission prompt. */
  label?: string;
  ms: number;
  spanId: number;
};

export type LoopbackUri = string;

export type MacCheck = {
  /** The exact command `fix` runs, to paste where it says, when there is one. */
  command?: string;
  /** What the person does about it, and where: in their own (admin) account, or at the Mac, in the account it joined from. */
  fix?: string;
  id: MacCheckId;
  /** Plain words: what the node found. */
  message: string;
  state: MacCheckState;
};

/** One setup check of the agents' Mac (docs: agents-mac.md), named as the doctor shows it: `<machine>/mac_<id>`. */
export type KnownMacCheckId =
  | "standard_user"
  | "other_homes"
  | "no_apple_id"
  | "no_secure_token"
  | "developer"
  | "xcode"
  | "ios_runtime"
  | "accessibility"
  | "screen_recording"
  | "gui_session"
  | "tools"
  | "keep_awake";
/** KnownMacCheckId, or a value from a newer hub. */
export type MacCheckId = KnownMacCheckId | (string & {});

export type KnownMacCheckState = "ok" | "fail" | "warn" | "unknown";
/** KnownMacCheckState, or a value from a newer hub. */
export type MacCheckState = KnownMacCheckState | (string & {});

export type MacCodeCreateInput = {
  hubUrl?: string;
};

export type MacCodeCreateOutput = {
  /** Six digits, shown as `123 456`; traded at `POST <hub>/pair/mac`. */
  code: string;
  expiresAt: Timestamp;
  /** Where the Mac reaches the hub: never a loopback address; none when the hub has only those. */
  hubUrl?: string;
  /** The machine id the Mac joins as. */
  machineId: MachineId;
  next?: string;
  truncated?: boolean;
};

/** Where a Mac setup code stands. */
export type KnownMacCodeState = "open" | "expired" | "used" | "revoked" | "closed";
/** KnownMacCodeState, or a value from a newer hub. */
export type MacCodeState = KnownMacCodeState | (string & {});

export type MacCodeStatusInput = {
  code: string;
};

export type MacCodeStatusOutput = {
  next?: string;
  /** Absent: the hub has no such code (pruned a day after it ended). */
  state?: MacCodeState;
  truncated?: boolean;
};

/**
 * The agents' Mac's setup, as its node checked it last (each heartbeat reads the quick checks again; the slow ones,
 * such as Xcode's, every few minutes and on a Test).
 */
export type MacHealth = {
  checks: MacCheck[];
  /** The macOS user the node runs as. */
  user: string;
};

/** The agents' Mac's tool, as the hub routes agents' `mac` calls to it. */
export type MacTool = {
  /** Why agents can't use it now, in plain words, while they can't. */
  note?: string;
  /** "Agents may use this Mac": the admin's switch, on unless set off. */
  on: boolean;
  /** Its node offers the tool now (`mac_tool`): online, on macOS, the tool on in its node.json. */
  ready: boolean;
};

/**
 * Why a machine is degraded, where a client acts on it (Machine.degradedCause): `claude_login`, no Claude login reaches
 * its agents; `starting`, its node just linked and its first check hasn't answered yet.
 */
export type DegradedCause = "claude_login" | "starting";

/** Whether claude is logged in on a machine, as its node last said; `unknown` when its check couldn't tell. */
export type ClaudeLogin = "logged_in" | "logged_out" | "unknown";

export type Machine = {
  /**
   * The agents' Mac (D298): a tool every project's agents use, never a runner. No agent or lead runs there,
   * and clients seal no secret to it. Absent on every other machine.
   */
  agentsMac?: boolean;
  /**
   * M8: the node's X25519 key from its hello; clients seal this machine's secrets to it. Absent: it takes no
   * secrets.
   */
  boxPubKey?: BoxPublicKey;
  /**
   * Whether claude is logged in there, as its node last said, whatever its status: in a workspace that runs no Claude, a
   * machine logged out of it is online all the same. `unknown`: checked, and it couldn't tell, so don't count on a login.
   * Absent: nothing said of it (no check answered yet, or an older hub).
   */
  claudeLogin?: ClaudeLogin;
  /**
   * Why it is degraded, where a client acts on it: "claude_login", no Claude login reaches its agents (on the hub's
   * runner, no Claude account is connected for hosted sandboxes); "starting", its node just linked and its first check
   * hasn't answered yet. Absent for any other reason, and while not degraded.
   */
  degradedCause?: DegradedCause;
  /** Plain language, set while status is "degraded". */
  degradedReason?: string;
  lastSeenAt: Timestamp;
  /** The machine's latest sleep its node reported on waking. */
  lastSlept?: SleptSpan;
  machineId: MachineId;
  name: string;
  nodeVersion: string;
  /**
   * The hub's own runner: it runs a bot's agents only in the team's hosted sandboxes (fleetd's computers), none on
   * the hub's machine. It is no computer of the team's. Absent on every other machine.
   */
  runner?: boolean;
  status: MachineStatus;
  /** Always empty: machines have no tags. Kept for older apps, which read the list. */
  tags?: string[];
};

export type MachineAddInput = {
  host?: SshHost;
  local?: boolean;
  machineId?: MachineId;
};

export type MachineAddOutput = {
  next?: string;
  run: MachineAddRun;
  truncated?: boolean;
};

export type MachineAddPlanInput = {
  /** The machine to add, over SSH from the hub. */
  host?: SshHost;
  /** The hub's own machine, without SSH. */
  local?: boolean;
  /** Defaults to the host's first label (the hub's host name for local). */
  machineId?: MachineId;
};

export type MachineAddPlanOutput = {
  host?: SshHost;
  /** Already a machine of this hub: adding it again repairs it. */
  joined: boolean;
  machineId: MachineId;
  next?: string;
  notes: string[];
  /** The machine's OS and CPU as its read found them: "linux-x64", "darwin-arm64". */
  platform: string;
  /** What machine_add would run there now, each planned; a machine already set up runs fewer. */
  steps: SetupStep[];
  truncated?: boolean;
};

/** A machine_add, as far as it got. */
export type MachineAddRun = {
  finishedAt?: Timestamp;
  /** Failed: what to do, then Retry. */
  fix?: string;
  /** The SSH host; absent for the hub's own machine. */
  host?: string;
  /** Done: claude on the machine is logged in. */
  loggedIn?: boolean;
  machineId: MachineId;
  /** Failed: what went wrong. */
  message?: string;
  /** What to know or do by hand: linger, an untested claude, claude not logged in. */
  notes: string[];
  runId: MachineAddRunId;
  startedAt: Timestamp;
  state: MachineAddState;
  /** Every step: first reading the machine, then the plan's (planned until they start), then the wait for the node. */
  steps: SetupStep[];
};

export type MachineAddRunId = string;

export type MachineAddState = "running" | "done" | "failed";

export type MachineAddStatusInput = {
  /** One run; absent: the recent runs, newest first. */
  runId?: MachineAddRunId;
};

export type MachineAddStatusOutput = {
  next?: string;
  runs: MachineAddRun[];
  truncated?: boolean;
};

/** `machine_add.step`'s data: a run started, moved a step or ended. machine_add_status reads the rest. */
export type MachineAddStepData = {
  machineId: MachineId;
  runId: MachineAddRunId;
  state: MachineAddState;
};

export type MachineAntigravityLoginInput = {
  /** Absent: check the sign-in, and start one when there is none. The code the sign-in page showed: finish it. */
  code?: string;
  machineId: MachineId;
};

export type MachineAntigravityLoginOutput = {
  /** A sign-in that started: where to sign in with Google. */
  loginUrl?: string;
  machineId: MachineId;
  /** The node's words: what happened, or why not. */
  message: string;
  next?: string;
  /** Antigravity on the machine is signed in, on this plan ("Google AI Pro"): already, or once the code ended it. */
  signedIn?: string;
  truncated?: boolean;
};

export type MachineClaudeLoginInput = {
  /** Absent: start the login, which answers its sign-in URL. The code the sign-in page showed: finish it. */
  code?: string;
  machineId: MachineId;
};

export type MachineClaudeLoginOutput = {
  /** A login that finished: claude on the machine is logged in now. */
  loggedIn?: boolean;
  /** A login that started: where to sign in. */
  loginUrl?: string;
  machineId: MachineId;
  /** The node's words: what happened, or why not. */
  message: string;
  next?: string;
  truncated?: boolean;
};

/** `machine.claude_login`. */
export type MachineClaudeLoginData = {
  claudeLogin: ClaudeLogin;
};

/** `machine.guard`. */
export type MachineGuardData = {
  /** true: new agents wait; false: they start again. */
  paused: boolean;
};

/** A host the hub can reach to add as a machine. */
export type MachineHost = {
  /** The SSH host; absent for the hub's own machine. */
  host?: SshHost;
  /** Already a machine of this hub (it may be offline). */
  joined: boolean;
  /** The machine id it gets. */
  machineId: MachineId;
  /** Where the hub found it. */
  source: MachineHostSource;
};

export type KnownMachineHostSource = "hub" | "set_up" | "ssh_config" | "tailnet";
/** KnownMachineHostSource, or a value from a newer hub. */
export type MachineHostSource = KnownMachineHostSource | (string & {});

export type MachineHostsInput = { [key: string]: unknown };

export type MachineHostsOutput = {
  hosts: MachineHost[];
  next?: string;
  truncated?: boolean;
};

/** Machine slug, [a-z0-9-]{1,32} */
export type MachineId = string;

export type MachineJoinInput = {
  /** The agents' Mac (`--mac`): the installer refuses an admin user, and the node runs as a tool, never a runner. */
  mac?: boolean;
  /** Left out, the computer that runs the line joins under its own name, made unique in the hub. */
  machineId?: MachineId;
  /** A machine that joined before: the line enrolls it again (`--rejoin`), which repairs it. */
  rejoin?: boolean;
};

export type MachineJoinOutput = {
  /** Single use; it enrolls only this machine id, or any name when the call named none. */
  code: string;
  expiresAt: Timestamp;
  /** `Name <email>`, the hub's commit identity for its nodes. */
  gitIdentity?: string;
  /** Where the machine reaches the hub. */
  hubUrl: string;
  /** The one line to run on the machine: it installs fleetd and joins. */
  line: string;
  /** The machine the code is for; absent when the call named none. */
  machineId?: MachineId;
  next?: string;
  truncated?: boolean;
};

/** A machine's load and running agents, from its heartbeat (every 15 s) and the hub's executors. */
export type MachineLive = {
  asOf: Timestamp;
  /**
   * When the hub's link to its node last came up: each new link (a restart, a rejoin) moves it, though a quick
   * restart never shows the machine offline. Absent while it has none, and from older hubs.
   */
  linkedSince?: Timestamp;
  /** Absent: the node does not report load (older node, or the read failed). Show no load then. */
  load?: NodeLoad;
  machineId: MachineId;
  name: string;
  /** Agent turns running there now. */
  running: number;
  /** Its latest sleep; show it while recent ([`crate::model::SleptSpan::recent_text`]). */
  slept?: SleptSpan;
  status: MachineStatus;
};

export type MachineRemoveInput = {
  /** Remove it even while it runs projects' leads, or a machine_add run for it is going; refused without. */
  force?: boolean;
  machineId: MachineId;
  /** Also delete the node's files and fleetd's claude.env on the machine. */
  purge?: boolean;
};

export type MachineRemoveOutput = {
  machineId: MachineId;
  next?: string;
  /** The hub held its node key and revoked it. */
  revoked: boolean;
  /** What ran on the machine; none for one the hub didn't set up (joined by itself). */
  steps: SetupStep[];
  truncated?: boolean;
};

/** One machine's part of `project_discover`. */
export type MachineRepos = {
  /**
   * Where a clone onto this machine goes by default: the first of ~/src, ~/code, ~/projects that exists, else
   * ~/src. Absolute.
   */
  cloneRoot?: string;
  machineId: MachineId;
  online: boolean;
  /** Why this machine could not be scanned (offline, an older node), with its fix. */
  problem?: ProjectProblem;
  /**
   * Where a new, empty project's folder goes by default (`project_add` with `create`), as `<this>/<name>`. Absolute;
   * absent when the machine's node can't make one.
   */
  projectsRoot?: string;
  repos: FoundRepo[];
};

/** What a machine is for. */
export type MachineRole = "agents" | "sessions";

/** A machine as Settings › Hub › Machines shows it: its roles, its session slots and what it can host. */
export type MachineRolesEntry = {
  /** Its node signs Google Antigravity in from the app (machine_antigravity_login); absent from older nodes. */
  antigravityLogin?: boolean;
  /** What it can host, as its node last reported; empty until it reports. */
  hosts?: HostCheck[];
  /** Its node hosts sessions for agents on other machines (newer nodes). */
  hostsOthers: boolean;
  /** Why it doesn't, in plain words, while it hosts sessions and doesn't. */
  hostsOthersNote?: string;
  /** The agents' Mac only (D298): it runs no agents whatever its roles say, and this is its tool. */
  mac?: MacTool;
  machineId: MachineId;
  /** The sessions it hosts at once: a person's setting, else what it fits. */
  maxSessions: number;
  /** A person's setting; absent: auto. */
  maxSessionsSet?: number;
  /** Where `maxSessions` comes from: "set", "auto: 8 CPUs, 16 GB". */
  maxSessionsWhy: string;
  name: string;
  /** Its node is linked to the hub now. */
  online: boolean;
  /** The caller may work there (operate): make a project, start agents. Absent from a hub before it. */
  operates?: boolean;
  roles: MachineRole[];
  /** Its sessions live now, its own agents' and other machines'. */
  sessionsLive: number;
  /** A Mac that lends iOS simulators: its real iPhone. */
  phone?: MachinePhone;
  /** A Mac that lends iOS simulators (the agents' Mac, or one that runs agents): how many at once. */
  sims?: MachineSims;
};

/** A Mac's real iPhone, for agents to borrow (`mac phone start`): its switch and, while on, what the Mac sees. */
export type MachinePhone = {
  checks: PhoneCheck[];
  connection?: PhoneConnection;
  holder?: PhoneHolder;
  /** When the Mac last saw the phone connected. */
  lastSeen?: Timestamp;
  /** Who waits, next first: people, then agents in the order they asked. */
  line: PhoneHolder[];
  locked?: boolean;
  model?: string;
  /** The phone's own name ("Ada's iPhone"); absent while none is plugged in. */
  name?: string;
  /** "Agents may use an iPhone plugged into this Mac": off until an admin turns it on. */
  on: boolean;
  os?: string;
  /** Why it can't be lent now, in a line; absent while it can. */
  problem?: string;
};

/** One step of a real iPhone's setup on its Mac, as the Mac sees it now. */
export type PhoneCheck = {
  /** What the Mac sees, when it is done: "Ada's iPhone, iPhone 15, iOS 18.1, by cable". */
  detail?: string;
  /** What a person does about it, in a plain line; absent when there is nothing to do. */
  fix?: string;
  /** trusted, developer_mode, signing, runner, camera; others may come. */
  id: string;
  label: string;
  ok: boolean;
};

/** How the real iPhone reaches its Mac now: by cable, over the network, or not at all (unplugged, asleep). */
export type KnownPhoneConnection = "usb" | "wifi" | "none";
export type PhoneConnection = KnownPhoneConnection | (string & {});

/** Who holds a real iPhone, or waits for it. */
export type PhoneHolder = {
  /** The app the agent said it tests (`mac phone start --app`). */
  app?: string;
  /** A person has control of the agent's lend now. */
  paused?: boolean;
  /** A person's own use ("I'm using it"), not an agent's. */
  person?: boolean;
  /** The lend's screen, when the caller may watch it (its own bot's agent). */
  sessionId?: BrowserSessionId;
  /** Since when it holds the phone; absent in the line. */
  since?: Timestamp;
  /** Who, as the caller may read it: a task's title, a person's name, or "An agent of another bot". */
  title: string;
  /** It is the caller themselves. */
  you?: boolean;
};

/** What a person does with a Mac's real iPhone from the Phone tab. */
export type PhoneAct =
  /** I'm using it: the phone is the caller's (or its holder's screen is), ahead of every agent. */
  | "use"
  /** The caller's own use ends: the phone goes to the next in line. */
  | "hand_back"
  /** The holder's lend ends now, whoever holds it. */
  | "end";

export type PhoneSetInput = {
  act: PhoneAct;
  machineId: MachineId;
};

export type PhoneSetOutput = {
  next: string;
  phone?: MachinePhone;
  truncated?: boolean;
};

/** How many iOS simulators a Mac runs at once. */
export type MachineSims = {
  /** How many run at once: a person's setting, else the default. */
  max: number;
  /** A person's setting; absent: the default. */
  set?: number;
};

export type MachineRolesInput = { [key: string]: unknown };

export type MachineRolesOutput = {
  /** Where a new project goes when none is named (`project_discover.best`). Absent: no machine is. */
  best?: MachineId;
  machines: MachineRolesEntry[];
  next?: string;
  /**
   * How long the hub keeps screens' recordings (`browser_retention_set`), for Settings › Hub › Machines › Screens.
   * Absent from a hub before it.
   */
  retention?: BrowserRetention;
  truncated?: boolean;
};

export type MachineRolesSetInput = {
  /** Drop the session cap: it hosts what it fits again. */
  autoSessions?: boolean;
  /** Drop the simulator setting: the Mac runs its default number at once again. */
  autoSims?: boolean;
  /** The agents' Mac only: "Agents may use this Mac", for every project's agents (leads never). */
  macTool?: boolean;
  machineId: MachineId;
  /** The most sessions it hosts at once, in place of what it fits. */
  maxSessions?: number;
  /** On a Mac that lends iOS simulators: how many run at once, in place of its default (2). */
  maxSims?: number;
  /** On a Mac that lends iOS simulators: "Agents may use an iPhone plugged into this Mac". */
  phone?: boolean;
  roles?: MachineRole[];
};

export type MachineRolesSetOutput = {
  machine: MachineRolesEntry;
  next?: string;
  truncated?: boolean;
};

/** `machine.slept`: epoch milliseconds. */
export type MachineSleptData = {
  fromMs: number;
  toMs: number;
};

export type MachineStatus = "online" | "offline" | "degraded";

/** How sure the matcher is that new work repeats a piece in flight. */
export type MatchStrength = "weak" | "strong" | "exact";

/** A Google account a bot can read, by its connection. */
export type MailAccount = {
  /** Its address, once known. */
  account?: string;
  /** The connection's name: google, google-2. */
  name: string;
};

export type McpArg = string;

/**
 * What the person marked a server's tools as, on its row (`McpServer.integration`). A server without one has no tool
 * marked as reading.
 */
export type McpIntegration = {
  /**
   * The server's tools that only read, as the person marked them when connecting it. A tool the policy blocks stays
   * blocked even when listed here.
   */
  readTools?: McpToolName[];
};

/** An OAuth server's sign-in as the app shows it; never a token. */
export type McpOauth = {
  /** The signed-in account's own address, where the service says it (Google's). */
  account?: string;
  /** The apps the person left unticked on Google's page ("Drive"): their tools say so. */
  missing?: string[];
  /** The person's own OAuth client, when the service doesn't let fleetd register itself. */
  clientId?: string;
  /** When the access token agents have now ends; the hub renews it before then. */
  expiresAt?: Timestamp;
  /** Where the person signs in: the authorization server, e.g. `https://auth.example.com`. */
  issuer: string;
  /**
   * What went wrong last, in words for the person: a sign-in that failed, or a token the service wouldn't renew.
   * None while it works.
   */
  problem?: string;
  /** When the person last signed in. */
  signedInAt?: Timestamp;
  /** A sign-in waiting for the person to finish it in their browser. */
  signingIn?: boolean;
  status: McpOauthStatus;
};

/** A person's own OAuth client: its id, and its secret sealed to the hub's own box key (`needsClient.boxPubKey`). */
export type McpOauthClientSet = {
  clientId: string;
  /** None for a public client, which has no secret. */
  sealedSecret?: SealedSecret;
};

/** A person's own OAuth client the hub knows from an earlier sign-in. */
export type McpOauthKnownClient = {
  clientId: string;
  /** The hub holds its secret: a start with this id and no secret keeps it. */
  secretKept: boolean;
};

/** What making one's own OAuth client takes. */
export type McpOauthNeedsClient = {
  /** The hub's own box key, which the client secret is sealed to. */
  boxPubKey: string;
  /** The service's sign-in server, where the client is made. */
  issuer: string;
  /** The person's own client is known already: only the address it must allow changed, to `redirectUri`. */
  known?: McpOauthKnownClient;
};

export type McpOauthStartInput = {
  /** The person's own OAuth client, for a service that doesn't let fleetd register itself. */
  client?: McpOauthClientSet;
  /**
   * Where this app reaches the hub: the service sends the person's browser back to `<hubUrl>/oauth/callback`.
   * Absent: the hub's own URL.
   */
  hubUrl?: string;
  /** A saved HTTP or SSE server of a project. */
  name: McpServerName;
  /**
   * Where this app listens on its own computer, `http://127.0.0.1:<port>/<path>`, or the phone app's `fleetd://oauth/callback`: a self-hosted hub sends the browser
   * on to it, and the app finishes with `oauth_finish`. A self-hosted hub refuses a start without one.
   */
  returnTo?: string;
  scope: McpScope;
};

export type OauthFinishInput = {
  /** The query the browser came to the app's `returnTo` with, as it is: the sign-in's state and what the service gave. */
  returned: string;
};

export type OauthFinishOutput = {
  next?: string;
  /** The sign-in finished and the connection is signed in. */
  ok: boolean;
  /** What the browser's tab says, in one line. */
  text: string;
  /** The tab's heading. */
  title: string;
  truncated?: boolean;
};

export type McpOauthStartOutput = {
  /** Open this in the person's browser: the service's own sign-in page. Absent with `needsClient`. */
  authorizeUrl?: string;
  /**
   * The service lets no app register itself: the person makes an OAuth client there that allows `redirectUri`,
   * then starts again with `client`.
   */
  needsClient?: McpOauthNeedsClient;
  next?: string;
  /** Where the service sends the browser back, a page the hub serves: what the person's own client must allow. */
  redirectUri: string;
  /** Where the server is now: a bot's server that signs in is the team's (global) from its sign-in on (D592). */
  scope?: McpScope;
  truncated?: boolean;
};

/** Whether a server signed in with OAuth has a token agents can use. */
export type KnownMcpOauthStatus = "connected" | "signed_out";
/** KnownMcpOauthStatus, or a value from a newer hub. */
export type McpOauthStatus = KnownMcpOauthStatus | (string & {});

/** Which of fleetd's agents get a server. A plain thread a person starts gets none. */
export type McpRoles = {
  /** The project's lead. */
  lead: boolean;
  /** Review and read tasks' agents: the ones that only read. */
  reviewers: boolean;
  /** Write tasks' agents. */
  writers: boolean;
};

/** Where a server is configured. */
export type McpScope = {
  kind: "global";
} | {
  kind: "project";
  machineId: MachineId;
  projectId: ProjectId;
};

/** One machine's box of a secret value. */
export type McpSeal = {
  machineId: MachineId;
  /** `crypto_box_seal` of the value to that machine's `boxPubKey`: up to 64 KiB, no NUL. */
  sealed: SealedSecret;
};

/** The machine a secret value was sealed to, with the fingerprint its node computed. */
export type McpSealedOn = {
  fingerprint: SecretFingerprint;
  machineId: MachineId;
};

/** One configured server as the hub keeps it. A secret has no value here. */
export type McpServer = {
  /**
   * Who connected a server the whole team signs in to (scope global, D592): they or an admin disconnect it. None
   * for one carried over from a bot, which an admin disconnects.
   */
  connectedBy?: PersonId;
  enabled: boolean;
  /** A stdio server's env. */
  env?: McpValue[];
  /** An HTTP or SSE server's headers. */
  headers?: McpValue[];
  /** The tools the person marked as only reading, for the hub's tool policy; none marks none. */
  integration?: McpIntegration;
  name: McpServerName;
  /**
   * It signs in with OAuth (`mcp_oauth_start`): the hub keeps the tokens and puts the access token in its
   * `Authorization` header. None: a key or nothing.
   */
  oauth?: McpOauth;
  /** A global server's bots: their sessions get it, no other's. Absent: every bot's; empty: none. A project's own server ignores it. */
  projects?: ProjectRef[];
  /**
   * Who holds the account's access for the hub, which makes this server's calls itself: `composio`, for the Google
   * connection. None: the server is reached at its `transport`.
   */
  provider?: string;
  roles: McpRoles;
  scope: McpScope;
  /**
   * Its last Test failed: why, where and when. None once a Test passes, or while it was never tested since it was
   * last saved. The apps show it as not working, never connected.
   */
  testFailed?: McpTestFailed;
  transport: McpTransport;
  updatedAt: Timestamp;
};

export type McpServerName = string;

export type McpServerRemoveInput = {
  name: McpServerName;
  scope: McpScope;
};

export type McpServerRemoveOutput = {
  next?: string;
  ok: true;
  truncated?: boolean;
};

export type McpServerSetInput = {
  /** Saved off when `roles` names no one. */
  enabled: boolean;
  /** A stdio server's env, the whole list: a value saved before and not here is removed. */
  env?: McpValueSet[];
  /** An HTTP or SSE server's headers, the whole list. */
  headers?: McpValueSet[];
  /** The tools the person marked as only reading, for the hub's tool policy. */
  integration?: McpIntegration;
  name: McpServerName;
  /** A global server's bots: their sessions get it, no other's. Absent: every bot's; empty: none. A project's own server ignores it. */
  projects?: ProjectRef[];
  /**
   * "Agents get it too": writers or reviewers gives it to the lead and every agent, else the lead alone (an older
   * app's other picks are saved as that).
   */
  roles: McpRoles;
  scope: McpScope;
  transport: McpTransport;
};

export type McpServerSetOutput = {
  /**
   * Machines whose node doesn't hold all of its secrets (offline when it was saved): their agents go without it
   * until it is saved again while they are online.
   */
  missingOn?: MachineId[];
  next?: string;
  server: McpServer;
  truncated?: boolean;
};

export type McpServerTestInput = {
  /** Where to test a global server; default: the first machine online. A project server is tested on its machine. */
  machineId?: MachineId;
  name: McpServerName;
  scope: McpScope;
};

export type McpServerTestOutput = {
  machineId: MachineId;
  next?: string;
  result: McpTestResult;
  truncated?: boolean;
};

export type McpServersGetInput = {
  /** Also every readable unarchived project's own servers, returned in `projects`. */
  allProjects?: boolean;
  /** Also this project's own servers. */
  project?: ProjectRef;
};

export type McpServersGetOutput = {
  /** Every project's, by name. */
  global: McpServer[];
  /** Whether Google can be connected here. Absent on a hub without it. */
  google?: GoogleState;
  next?: string;
  /** The asked project's own, by name; each replaces a global one of the same name there. */
  project?: McpServer[];
  /** When `allProjects` was set: every readable unarchived project's own servers, by project and name. */
  projects?: McpServer[];
  truncated?: boolean;
};

/** A server's last Test, which failed: why, the machine it ran on, and when. */
export type McpTestFailed = {
  at: Timestamp;
  /** Why, in the Test's own words: what went wrong, the server's stderr tail for a command. */
  error: string;
  machineId: MachineId;
};

/** What a connection test found: the tools a server lists, or why it couldn't be reached. */
export type McpTestResult = {
  /** Why the test failed: what went wrong, the server's stderr tail for a command. */
  error?: string;
  /** The name and version the server gave, e.g. `github-mcp 1.2.0`. */
  server?: string;
  /** The server wants the person to sign in (OAuth), not a key: the app offers Sign in. */
  signIn?: boolean;
  tools?: McpToolInfo[];
  /** The server is on the team's tailnet and was reached through Tailscale. */
  via?: "tailnet";
};

/** One tool a server lists. */
export type McpToolInfo = {
  description?: string;
  name: string;
  /** What the hub's tool policy does with it (`hub/integrations`), filled in by the hub. */
  policy?: ToolPolicy;
  /** The server says the tool only reads (MCP's `readOnlyHint`): the connect screen offers it as one to run unasked. */
  readOnly?: boolean;
};

export type McpToolName = string;

/** How claude reaches a server. */
export type McpTransport = {
  args?: McpArg[];
  command: McpArg;
  type: "stdio";
} | {
  type: "http";
  url: McpUrl;
} | {
  type: "sse";
  url: McpUrl;
};

export type McpUrl = string;

/** One env variable or header as the hub keeps it: a plain one's value, or the machines a secret's node holds it on. */
export type McpValue = {
  /** kind vault: which value; absent, a login's password or a variable's value. */
  field?: McpVaultField;
  /** kind vault: the item. */
  itemId?: VaultItemId;
  kind: McpValueKind;
  /** kind vault: the item's label when the server was saved. */
  label?: string;
  name: McpValueName;
  /** kind vault: put before the value, e.g. `Bearer `. */
  prefix?: string;
  /** kind vault: why agents go without it, in plain words (the item was deleted, or isn't one this server may use). */
  problem?: string;
  /** A secret's: each machine whose node holds it. A project server's, its machine. */
  sealedOn?: McpSealedOn[];
  /** A plain value. */
  value?: EnvValue;
};

/** How a server's value is kept: plain, a secret sealed by the app, or a vault item the hub seals to the machines. */
export type McpValueKind = "plain" | "secret" | "vault";

export type McpValueName = string;

/** One env variable or header of a server being saved. */
export type McpValueSet = {
  kind: "plain";
  name: McpValueName;
  value: EnvValue;
} | {
  kind: "secret";
  name: McpValueName;
  sealed: McpSeal[];
} | {
  kind: "keep";
  name: McpValueName;
} | {
  kind: "paste";
  name: McpValueName;
  prefix?: string;
  /**
   * `crypto_box_seal(hubBoxKey, utf8 JSON {"value": <the pasted value>})`: the hub keeps it in the team vault as a token
   * named after the server and this name, and saves the value as that item's.
   */
  sealed: SealedSecret;
} | {
  field?: McpVaultField;
  itemId: VaultItemId;
  kind: "vault";
  name: McpValueName;
  prefix?: string;
};

/** Which of a vault item's values: a login's password, or a variable's value. */
export type McpVaultField = "password" | "value";

/**
 * What memory writes are held to, in characters. A write past a cap is refused; a file already past a lowered cap
 * stays as it is until it is next written.
 */
export type MemoryCaps = {
  /** Each project's `MEMORY.md`. */
  index: number;
  /** A project's files together, `MEMORY.md` included. */
  project: number;
  /** Each topic file. */
  topic: number;
  /** Each person's own memory (the shared `user.md` too). */
  user: number;
};

/** Who taught a line of a bot's memory file. */
export type MemoryAuthor = {
  /** When they taught it. */
  at: Timestamp;
  /** Absent: the lead's own. */
  by?: PersonRef;
  /** The entry, as the file has it without its "- ". */
  text: string;
};

export type MemoryFile = {
  /** A bot's file: who taught each line that has a record, in the file's order. Absent: none has. */
  authors?: MemoryAuthor[];
  cap: number;
  chars: number;
  /** Newest first. */
  notes: MemoryNote[];
  scope: MemoryScope;
  text: string;
  /** A topic file; absent for a core (`user.md`, `MEMORY.md`). */
  topic?: MemoryTopic;
  updatedAt?: Timestamp;
};

export type MemoryGetInput = {
  /** Also that project's MEMORY.md and topic files; absent: your own memory only. */
  projectRef?: ProjectRef;
};

/** A recorded memory change (remember, forget, or nightly refresh/tidy) that can be inspected and undone from Settings › Memory and Activity. */
export type MemoryChange = {
  createdAt: Timestamp;
  memoryRefreshed?: MemoryRefreshed;
  messageId: ChatMessageId;
  projectRef: ProjectRef;
  remembered?: RememberedItem;
  text: string;
};

export type MemoryGetOutput = {
  /** The hub's caps. Absent from older hubs. */
  caps?: MemoryCaps;
  /** Recent memory changes (remembered, forgotten, refreshed/tidied) with Undo state, newest first. */
  changes?: MemoryChange[];
  /** With projectRef: MEMORY.md first, then the topic files by name. */
  files?: MemoryFile[];
  /** With projectRef: the bot's changes held for an admin's OK, oldest first. Absent when none waits. */
  held?: MemoryHeld[];
  next?: string;
  projectCap?: number;
  /** With projectRef: the project's files together, and their cap. */
  projectChars?: number;
  /**
   * The last tidy of your own memory: its "Memory refreshed" line, which memory_undo takes back. In a chat only when
   * you have a bot of your own; else only here.
   */
  tidied?: ChatMessage;
  /** How the last tidy of your own memory went, and why when it failed or was skipped. */
  tidyRun?: MemoryRefreshRun;
  truncated?: boolean;
  /**
   * Your own memory's core: how you work, read by the agents of work you start and by the leads you write to. Empty for a key
   * with no person. The one shared user.md on a hub from before people.
   */
  user: MemoryFile;
  /** Your own memory's topic files, by name. */
  userFiles?: MemoryFile[];
};

export type MemoryImportInput = {
  /** The other assistant's answer. Absent or blank: only the prompt. */
  text?: string;
};

export type MemoryImportOutput = {
  /** Written to your memory, in the order they went in. Empty without text. */
  added: MemoryImported[];
  cap: number;
  /** Your memory's length after the import, and its cap. */
  chars: number;
  next?: string;
  /** The export prompt to copy, the same text every app shows. */
  prompt: string;
  /** Distilled but not written, and why. */
  skipped: MemorySkipped[];
  truncated?: boolean;
};

/** A bot memory change held for an admin's OK: `memory_hold_answer` keeps it or not. */
export type MemoryHeld = {
  at: Timestamp;
  /** Who taught it; absent: the lead, on no one's message. */
  by?: PersonRef;
  /** It takes `text` out of the file instead of adding it. */
  forgotten?: boolean;
  /** Its chat line, which `memory_hold_answer` names. */
  messageId: ChatMessageId;
  /** The whole entry it goes in place of. */
  replaced?: string;
  text: string;
  topic?: MemoryTopic;
};

/** Waiting for an admin, kept by one, or not kept. */
export type MemoryHold = "waiting" | "kept" | "dropped";

export type MemoryHoldAnswerInput = {
  /** True writes it to the bot's memory; false drops it. */
  keep: boolean;
  /** The held line's chat line (`MemoryHeld.messageId`). */
  messageId: ChatMessageId;
  projectRef: ProjectRef;
};

export type MemoryHoldAnswerOutput = {
  next?: string;
  ok: true;
  truncated?: boolean;
};

/** Why an imported entry wasn't written. */
export type MemoryImportSkip = "duplicate" | "secret" | "full";

/** An entry an import wrote to the person's own memory. */
export type MemoryImported = {
  /** The whole entry already there that it merged with and replaced. */
  replaced?: string;
  text: string;
};

/** An entry `remember` wrote that is still in its file: when, and the chat line that said so. */
export type MemoryNote = {
  at: Timestamp;
  messageId: ChatMessageId;
  projectRef: ProjectRef;
  text: string;
};

/**
 * The nightly memory refresh (hub/memory/refresh), listed with a project's automations as a built-in row: a hub job,
 * not an automation. Its hour is the hub's (`policy.memory_refresh_at` in `policy.tz`, set by an admin), its switch
 * the project's `memory_refresh` setting; it has no prompt to edit, no webhook and no delete.
 */
export type MemoryRefreshJob = {
  /** Its hour, "HH:MM" in `tz`. */
  at: string;
  /** The run going now, else the last one. */
  lastRun?: MemoryRefreshRun;
  /** Absent while off. */
  nextRunAt?: Timestamp;
  /** Always true: the refresh can't be turned off. Kept for older apps, which offered a switch. */
  on: boolean;
  tz: TimeZone;
};

/** One refresh: when it started (or was skipped), how it went, and what it changed in memory. */
export type MemoryRefreshRun = {
  /** Entries added, put in place of another, and removed: the "+a ~b −c" of its chat line. */
  added: number;
  at: Timestamp;
  removed: number;
  replaced: number;
  /** running, done (it completed), failed (it didn't start, failed or ran past its hour) or skipped. */
  state: AutomationRunState;
  trigger: AutomationTrigger;
  /** Why it was skipped or failed. */
  why?: string;
};

export type MemoryRefreshRunInput = {
  projectRef: ProjectRef;
};

export type MemoryRefreshRunOutput = {
  memoryRefresh: MemoryRefreshJob;
  next?: string;
  truncated?: boolean;
  /** Why it didn't start; absent when it did. */
  why?: string;
};

/**
 * What a nightly memory refresh changed, as one line in the project's chat: each change with its own Undo, and Undo
 * all. Posted only when something changed.
 */
export type MemoryRefreshed = {
  /** In the order the refresh made them; the first [`REFRESHED_LISTED`] when it made more. */
  items: RememberedItem[];
  /** Every change it made, when that is more than `items` lists. Undo all takes them all back. */
  total?: number;
  /** How many of all its changes are undone, when any is: those past `items` too, which the line doesn't show. */
  undone?: number;
};

export type MemoryScope = "user" | "project";

export type MemorySetInput = {
  /**
   * User scope: another person's memory, only to delete it (empty text) once they are removed from the hub,
   * by an owner's or admin's device. Absent: your own; nobody else edits it.
   */
  personId?: PersonId;
  /** Required with scope project. */
  projectRef?: ProjectRef;
  scope: MemoryScope;
  /** The whole file. Empty deletes it (a topic's index line too). */
  text: string;
  /** A topic file; absent, the core (user.md, or with scope project MEMORY.md). */
  topic?: MemoryTopic;
};

export type MemorySetOutput = {
  file: MemoryFile;
  next?: string;
  truncated?: boolean;
};

export type MemorySkipped = {
  text: string;
  why: MemoryImportSkip;
};

/** Lowercase slug, [a-z0-9][a-z0-9-]{0,47}, other than memory */
export type MemoryTopic = string;

export type MemoryUndoInput = {
  /**
   * A "Memory refreshed" line's listed change, by its place in the line (0 first); absent, every change not yet
   * undone, listed or not.
   */
  item?: number;
  /** The chat line that said "Remembered: …", "Forgot: …" or "Memory refreshed: …". */
  messageId: ChatMessageId;
  projectRef: ProjectRef;
};

export type MemoryUndoOutput = {
  next?: string;
  ok: true;
  truncated?: boolean;
};

/** How a landed change reached the default branch. The fixed order, bottom up on every chart, is the order here. */
export type KnownMergeRoute = "train" | "fleetd_by_hand" | "outside" | "direct";
/** KnownMergeRoute, or a value from a newer hub. */
export type MergeRoute = KnownMergeRoute | (string & {});

/** How the default branch may be merged into. */
export type MergeRules = {
  /** Branch protection or an active ruleset applies to the default branch. */
  protected: boolean;
  /** Approving reviews a pull request needs. */
  requiredReviews?: number;
  /** Active rulesets that apply to the default branch, by name. */
  rulesets: string[];
  /** Absent when gh could not read the repository settings. */
  squashAllowed?: boolean;
  /** Pull requests must be up to date with the base before merging. */
  strict?: boolean;
};

/**
 * Pull requests merged per day: landed changes of all four routes over the range's calendar days (today as a
 * fraction, at least an hour).
 */
export type MergedTile = {
  byRoute: RouteCounts;
  n: number;
  perDay: number;
  /** The previous period of the same length; absent when nothing was read that far back. */
  previousPerDay?: number;
  spark: SparkPoint[];
};

/** The previous period of the same length, for the compare toggle. */
export type MetricsComparePeriod = {
  days: MetricsDay[];
  since: Timestamp;
  until: Timestamp;
};

/** What the numbers cover and what they can't. */
export type MetricsCoverage = {
  /** What fleetd can't see of the person's time, one plain line each, for the info sheet. */
  invisible: string[];
  repos: RepoCoverage[];
  stale: RepoStale[];
};

/** One calendar day in the viewer's zone; days with nothing are present too. */
export type MetricsDay = {
  day: LocalDate;
  human: SourceMs[];
  merged: RouteCounts;
  /** Bots and other merges not counted that day. */
  notCounted: SkipCount[];
  /** Absent from a hub before the train's figures. */
  pipeline?: PipelineDay;
};

export type MetricsGetInput = {
  /** Add the previous period of the same length's days (the tiles always carry its figures). */
  compare?: boolean;
  /** Absent: every project you can read, each repo counted once. */
  projectRef?: ProjectRef;
  since: Timestamp;
  tz: TimeZone;
  /** Absent: now. */
  until?: Timestamp;
};

export type MetricsGetOutput = {
  /** The range's slowest GitHub Actions jobs, slowest first; absent from a hub before the train's figures. */
  ciJobs?: CiJob[];
  compare?: MetricsComparePeriod;
  coverage: MetricsCoverage;
  /** Every calendar day of the range in `tz`, oldest first, empty days included. */
  days: MetricsDay[];
  /** Landed changes in the range, newest first; `truncated` when there were more than fit. */
  merges: MetricsMerge[];
  mergesTotal: number;
  next?: string;
  /** Without projectRef: one row per repo. */
  repos?: MetricsRepoRow[];
  /** Per-order request time (asking to done), open orders, and kept-apart counts; absent from older hubs. */
  requests?: MetricsRequests;
  /** Escaped bugs and each reviewer's findings; absent from a hub before it measured them. */
  reviews?: MetricsReviews;
  since: Timestamp;
  tiles: MetricsTiles;
  truncated?: boolean;
  until: Timestamp;
};

/** One human request (order) behind the request-time figure, done or still open. */
export type MetricsRequestOrder = {
  /** When the lead marked the order done; absent while still open. */
  doneAt?: Timestamp;
  /** Elapsed time from asking to done when closed, or age when still open. */
  durationMs: number;
  /** The chat message that requested the order, when known. */
  messageId?: ChatMessageId;
  /** Which bot owns the order, for linking to its chat. */
  projectRef?: ProjectRef;
  /** When the order was asked for (matches `getRequested`). */
  requestedAt: Timestamp;
  /** How `requestedAt` was determined: submitted (`source`), chat message (`chat`), or order opening (`opened`). */
  requestedBasis?: RequestedBasis;
  /** Plain order title. */
  title?: string;
  /** Internal key only. */
  workstreamId: WorkstreamId;
};

/** Per-order request time: asking to done, once per human request, with unfinished requests and excluded orders counted. */
export type MetricsRequests = {
  /** Automation and scheduled-check orders kept apart in the period. */
  automated: number;
  /** Orders requested by another bot, counted separately from human requests. */
  betweenBots?: number;
  /** Human orders closed as done in the period. */
  done: number;
  /** Done human orders in the period, newest-done first. */
  doneOrders: MetricsRequestOrder[];
  /** Of `done`, orders timed from when the lead opened the order rather than an explicit ask. */
  fromOpened: number;
  /** Median asking-to-done time across all `done` orders in the period. */
  medianMs?: number;
  /** Age of the oldest still-open human order. */
  oldestOpenMs?: number;
  /** Still-open human orders. */
  open: number;
  /** Still-open human orders, longest-open first. */
  openOrders: MetricsRequestOrder[];
  /** Nearest-rank 90th percentile across all `done` orders in the period. */
  p90Ms?: number;
  /** Previous period's count of done human orders. */
  previousDone?: number;
  /** Previous period's median asking-to-done time. */
  previousMedianMs?: number;
  /** Previous period's nearest-rank 90th percentile. */
  previousP90Ms?: number;
  /** Orders cancelled in the period or left open on archived bots, excluded from timing. */
  stopped: number;
};

/** One landed change, for the list and the hovers. */
export type MetricsMerge = {
  additions?: number;
  author?: ActorKind;
  /** The train's batch PR it landed in. */
  batchPr?: number;
  changeId?: ChangeId;
  deletions?: number;
  /** The stages between requested and merged: its first PR opened, its review passed. */
  firstPrAt?: Timestamp;
  mergedAt: Timestamp;
  mergedBy?: ActorKind;
  orderToMergedMs?: number;
  prCreatedAt?: Timestamp;
  /** Absent on a direct push. */
  prNumber?: number;
  prOpenToMergedMs?: number;
  /** The project that owns it on this hub; the same repo may be checked out by others (`MetricsRepoRow`). */
  projectRef?: ProjectRef;
  repo: RemoteRepo;
  requestedAt?: Timestamp;
  requestedBasis?: RequestedBasis;
  reviewPassedAt?: Timestamp;
  route: MergeRoute;
  /** Its time in the train and its CI runs, from the train's own records; absent when the hub kept none. */
  pipeline?: MergePipeline;
  /** The ledger claim of a human session that saw this work before it landed. */
  seenClaim?: string;
  /** The merge, squash or pushed commit on the default branch. */
  sha?: CommitSha;
  taskId?: TaskId;
  title?: string;
  /** The person's touches that belong to this PR: reviews on it, its merge by hand. */
  touches: number;
  url?: string;
  workstreamId?: WorkstreamId;
  /** The order's own title; `title` is the PR's. Absent with no order, and from older services. */
  workstreamTitle?: string;
};

/** One repo's four numbers, for the cross-fleet table under "All projects". */
/**
 * How review did on the range's merged PRs the train reviewed: those later found buggy (escaped), by Review level and
 * by reviewer, and what became of each reviewer's findings.
 */
export type MetricsReviews = {
  byLevel: MetricsReviewLevel[];
  byReviewer: MetricsReviewer[];
  /** Of them, PRs found buggy later: reverted, or named by a later fix. */
  escaped: number;
  /** The newest escapes, newest first. */
  escapes: MetricsEscape[];
  /** Merged PRs the train reviewed in the range. */
  merged: number;
};

/** Merged PRs and escapes at one Review level; `panel` when the extra reviewers looked at them too. */
export type MetricsReviewLevel = {
  escaped: number;
  level: "standard" | "auto" | "thorough";
  merged: number;
  panel: boolean;
};

/**
 * One kind of reviewer on one profile: its reviews, the merged PRs it looked at and how many escaped, and its findings
 * by what became of them (fixed, disputed, ignored; a finding that couldn't be checked counts in none).
 */
export type MetricsReviewer = {
  blocking: number;
  /** Fixed of the blocking findings checked. */
  blockingFixRatePct?: number;
  disputed: number;
  escaped: number;
  findings: number;
  /** Fixed of the findings checked. */
  fixRatePct?: number;
  fixed: number;
  ignored: number;
  lane: "reviewer" | "breaker" | "second" | "check";
  outputTokensPerReview?: number;
  profile?: string;
  prs: number;
  reviews: number;
  /** Input, cache and output tokens, over the reviews whose runs reported them. */
  tokensPerReview?: number;
};

/** A merged PR found buggy later, and how: reverted, named by a later fix, or blamed by a fix order for a red check. */
export type MetricsEscape = {
  /** What found it: the reverting or fixing PR (`#12`), or the red check. */
  by: string;
  /** Whether a review finding on it had named a file the fix changed. Absent when not known. */
  flagged?: boolean;
  foundAt: Timestamp;
  how: "revert" | "fix" | "fix_order";
  prNumber: number;
  repo: RemoteRepo;
  title?: string;
  url?: string;
};

export type MetricsRepoRow = {
  humanPerPrMs?: number;
  mergedPerDay: number;
  n: number;
  orderToMergedMedianMs?: number;
  /** Every project on this hub with it checked out, so the same merges show under each. */
  projects: ProjectRef[];
  repo: RemoteRepo;
  /** Merged per day over slices of the range. */
  spark: SparkPoint[];
  throughFleetdPct?: number;
};

/** The KPI row: all four, equal. */
export type MetricsTiles = {
  human: HumanTile;
  merged: MergedTile;
  orderToMerged: OrderToMergedTile;
  /** The train's row under it; absent from a hub before the train's figures. */
  pipeline?: PipelineTiles;
  throughFleetd: ThroughFleetdTile;
};

/** The train's KPI row: CI, CI passing first time, review rounds and PRs sent back, over its merged PRs. */
export type PipelineTiles = {
  ci: CiTile;
  firstPass: FirstPassTile;
  reviews: ReviewsTile;
  sentBack: SentBackTile;
};

/** GitHub Actions per merged PR: the wall time of the run it merged on, and its share of runner time. */
export type CiTile = {
  /** Absent when `n` is 0. */
  medianMs?: number;
  /** Merged PRs with a CI run the train read. */
  n: number;
  p90Ms?: number;
  previousMedianMs?: number;
  previousRunnerPerPrMs?: number;
  runnerMedianMs?: number;
  /** Runner time over `n`: every job's run time, a batch's split over the PRs in it. */
  runnerPerPrMs?: number;
  runnerTotalMs: number;
  spark: SparkPoint[];
};

/** Merged PRs whose first CI run passed. */
export type FirstPassTile = {
  /** Jobs that failed and passed when the train re-ran them. */
  flaky: number;
  n: number;
  pct?: number;
  previousPct?: number;
  spark: SparkPoint[];
};

/** Review rounds per merged PR, and the blocking findings they raised. */
export type ReviewsTile = {
  blockingPerPr?: number;
  n: number;
  perPr?: number;
  previousPerPr?: number;
  spark: SparkPoint[];
};

/** Merged PRs the train sent back to their writer at least once: for a conflict, or for red CI. */
export type SentBackTile = {
  /** PRs sent back for a conflict. */
  conflicts: number;
  n: number;
  pct?: number;
  previousPct?: number;
  /** PRs sent back for red CI. */
  redCi: number;
  spark: SparkPoint[];
};

/** A day's merged PRs the train kept records for: their stage times summed, and how many went back to their writer. */
export type PipelineDay = {
  /** The median CI wall time of its PRs with a CI run, for the trend. */
  ciMedianMs?: number;
  n: number;
  /** The median of its PRs' shares of runner time. */
  runnerMedianMs?: number;
  sentBack: SentBack;
  stages: StageMs;
};

/** Time in each of the train's stages, ms. */
export type StageMs = {
  /** Back with its writer, for a conflict or red CI. */
  back: number;
  ci: number;
  merge: number;
  /** Waiting in the train's line, and its rebases. */
  queue: number;
  /** In review, and the fixes its findings asked for. */
  review: number;
};

/** How many times a PR went back to its writer, or how many PRs did, by why. */
export type SentBack = {
  conflicts: number;
  redCi: number;
};

/** One landed change's time in the train and its CI runs. */
export type MergePipeline = {
  blocking: number;
  /** Every head the train ran CI on for it. */
  ciRuns: number;
  /** GitHub Actions wall time of the run it merged on: its first job's start to its last job's end. */
  ciWallMs?: number;
  /** Its first CI run passed. */
  firstPass?: boolean;
  flaky: number;
  redRuns: number;
  reviews: number;
  /** Its share of the run time of every job run for it; a batch's runs are split over its PRs. */
  runnerMs?: number;
  sentBack: SentBack;
  /** The slowest job of the run it merged on. */
  slowestJob?: CiJobTime;
  stages: StageMs;
  /** The run it merged on: the train's push to its first job's start. */
  waitMs?: number;
};

export type CiJobTime = {
  ms: number;
  name: string;
};

/** One GitHub Actions job over the range's CI runs, each run counted once. */
export type CiJob = {
  /** Runs it failed in. */
  failed: number;
  /** Over the runs it passed in. */
  medianMs: number;
  name: string;
  p90Ms: number;
  previousMedianMs?: number;
  repo: RemoteRepo;
  runs: number;
};

export type ModelAccountsGetInput = {
  provider: ModelProvider;
};

export type ModelAccountsGetOutput = {
  /** The workspace's API key for the provider (Google: the team's Gemini key), once an admin saved one. */
  hubApi?: ClaudeHubApi;
  /** What projects' leads and work nobody started run on, on the provider. */
  leadsRunOn: ClaudeRunsOn;
  /** The caller's own setup; absent for a key with no person. */
  me?: PersonModel;
  next?: string;
  provider: ModelProvider;
  /** The workspace's switches, Claude's: members may use the workspace's key on every provider or on none. */
  settings: ClaudeSettings;
  truncated?: boolean;
};

export type ModelChoiceSetInput = {
  /** Absent: their own sign-in once connected, else the workspace's key. */
  choice?: ClaudeChoice;
  provider: ModelProvider;
};

export type ModelChoiceSetOutput = {
  me: PersonModel;
  next?: string;
  truncated?: boolean;
};

export type ModelName = string;

/** A model provider beside Claude: `google` (Antigravity), `openai` (Codex), `xai` (Grok Build). */
export type KnownModelProvider = "google" | "openai" | "xai";
/** KnownModelProvider, or a value from a newer hub. */
export type ModelProvider = KnownModelProvider | (string & {});

export type ModelSigninInput = {
  add?: true;
  attemptId?: string;
  /** The code the sign-in page showed; absent starts a sign-in. */
  code?: string;
  /** The machine to start the sign-in on; absent: one already holding the person's sign-in, else the first agent
   * machine online. Either way the workspace then brings it to the other machines. */
  machineId?: MachineId;
  provider: ModelProvider;
};

export type ModelSigninOutput = {
  /** The page to sign in at, then call again with the code it shows. */
  loginUrl?: string;
  me?: PersonModel;
  next?: string;
  /** Signed in: the plan's name ("Google AI Pro"). */
  signedIn?: string;
  truncated?: boolean;
};

export type ModelSigninRemoveInput = {
  accountId?: ClaudeAccountId;
  provider: ModelProvider;
};

export type ModelSigninRemoveOutput = {
  me: PersonModel;
  next?: string;
  truncated?: boolean;
};

/**
 * Where the model list came from: the Models API on the hub's API key, or fleetd's own list of current Claude
 * models.
 */
export type ModelSource = "api" | "builtin";

/** A person's own sign-in to a provider: never the sign-in, only where it is. */
export type ModelSubscription = {
  connectedAt: Timestamp;
  lastTest?: ClaudeTest;
  /** The plan it is signed in on ("Google AI Pro"). */
  plan?: string;
  /** Each machine whose node holds it; on fleetd's computers, empty. */
  sealedOn: ClaudeSealedOn[];
};

export type MouseAction = "pressed" | "released" | "moved" | "wheel";

/** A mouse button, as CDP names it. */
export type MouseButton = "none" | "left" | "middle" | "right";

/** Space on the volume holding a node's worktrees and build cache. */
export type NodeDisk = {
  /** Free for the node's user. */
  freeBytes: number;
  /**
   * Below this the hub starts no new agents there: node.json's `minFreeGb`, else 10% of the volume,
   * at least 20 GB and at most 100 GB.
   */
  minFreeBytes: number;
  totalBytes: number;
};

/** What a machine reports about itself with each heartbeat. */
export type NodeLoad = {
  /** Whether the machine can host android sessions; absent where node.json turns them off and from older nodes. */
  android?: AndroidHealth;
  /** Logical CPUs. */
  cpus: number;
  /**
   * Whether the machine can host Linux desktop sessions, and in what; absent where node.json turns them off and
   * from older nodes.
   */
  desktop?: DesktopHealth;
  /** The volume holding the node's worktrees and build cache; absent from older nodes and when it can't be read. */
  disk?: NodeDisk;
  /**
   * Disk to allow per new agent's worktree: an older node's node.json `diskPerAgentGb`, or its 5 GB default. A
   * node now sends none: the hub counts 5 GB.
   */
  diskPerAgentBytes?: number;
  /**
   * What the machine can host for sessions (a browser, an Android emulator, an iOS simulator, a desktop); absent
   * from older nodes.
   */
  hosts?: HostCheck[];
  /**
   * Whether the machine can host iOS sessions; absent off macOS, where node.json turns them off, on a Mac without
   * Xcode that didn't opt in, and from older nodes.
   */
  ios?: IosHealth;
  /**
   * The latest claude.ai subscription limit of each type claude reported. Empty behind API keys and gateways,
   * which send none.
   */
  limits?: LoginLimit[];
  /** The 1-minute load average. */
  load1: number;
  /**
   * The agents' Mac's setup checks, run by its node as its own user with no admin; absent on any other machine and
   * from older nodes.
   */
  mac?: MacHealth;
  /**
   * Memory to allow per agent when sizing the machine's cap: an older node's node.json `memPerAgentGb`, or its
   * 2 GB default. A node now sends none: the hub sizes it.
   */
  memPerAgentBytes?: number;
  /** Physical memory; absent from older nodes and when it can't be read. */
  memTotalBytes?: number;
  /** Memory in use (total minus available), percent. */
  memUsedPct?: number;
  /**
   * Whether the machine's own network hardware holds an IPv4 address; absent off Linux, on a machine with no network
   * hardware of its own (a container), and from older nodes.
   */
  network?: NodeNetwork;
  /**
   * Where each of the node's live sessions runs (thread id → "local" or a hosted provider): a hosted box from its
   * making until it is destroyed, a claude on the machine while it lives. Absent for none, and from older nodes.
   */
  places?: { [key: string]: string };
  /**
   * The hosted providers whose boxes the machine's node can make (it holds their keys): the slot board places agents
   * there once the machine's own slots are full, each up to the team's limit. Absent for none, and from older nodes.
   */
  sandboxes?: string[];
  /**
   * What the machine's node found wrong with a hosted provider just now, one each at most: the hub shows it on the
   * provider's row and in queued agents' reasons. Absent while all is well, and from older nodes.
   */
  sandboxTrouble?: NodeSandboxTrouble[];
};

/**
 * A hosted provider in trouble on a node: `start`, set aside after it refused a box or one didn't come up there, no box
 * asked of it until `until` (epoch ms); `keep_alive`, its live boxes couldn't be extended at the last try.
 */
export type NodeSandboxTrouble = {
  /** Epoch ms: when the provider starts boxes again after refusing for its account's limit. */
  freeAt?: number;
  provider: string;
  /** Its kind: invalid_key, limit, billing, rate, unreachable or failed (SandboxCheckReason). */
  reason: string;
  /** Epoch ms; only for `start`. */
  until?: number;
  what: string;
  /** The provider's or box's own sentence. */
  why: string;
};

/**
 * The machine's IPv4, as its node reads its network interfaces (node/network.rs): only those of its own hardware
 * count, not loopback, tunnels (Tailscale), bridges or containers' veths.
 */
export type NodeNetwork = {
  /** While `ipv4` is false, the interface to bring back: the one holding a link-local address, else the first. */
  iface?: string;
  /** One of them holds a routable IPv4 address: not 169.254.x link-local, which is what's left when DHCP times out. */
  ipv4: boolean;
};

/**
 * When a client may interrupt the human with an event marked `attention`. Quiet windows are absolute times the
 * hub computes from `policy.quiet_hours` in `policy.tz`: the one under way (if any) and the next.
 */
export type NotifyPolicy = {
  /** At most one notification per this many seconds; what arrives meanwhile is folded into the next. */
  coalesceSec: number;
  /**
   * Only "urgent" events notify inside these; empty when quiet hours are off. Ask again after the last one ends
   * or on decision.recorded.
   */
  quiet: QuietWindow[];
};

/** A Credit Card item a person's 1Password token reads, for the project's card picker. */
export type OnePasswordCard = {
  ref: OpItemReference;
  title: string;
  vault: string;
};

export type OnePasswordCardsInput = {
  /** Where to list them; default: the first machine online that holds the token. */
  machineId?: MachineId;
  /**
   * The project the card is for: listed on its machine with the token its fills use (its own
   * OP_SERVICE_ACCOUNT_TOKEN variable, else the caller's).
   */
  project?: ProjectRef;
};

export type OnePasswordCardsOutput = {
  cards: OnePasswordCard[];
  /** Why none could be listed, the token masked; absent when it worked. */
  error?: string;
  machineId: MachineId;
  next?: string;
  truncated?: boolean;
};

export type OnePasswordGetInput = { [key: string]: unknown };

export type OnePasswordGetOutput = {
  next?: string;
  /** The caller's saved token; absent until they save one. */
  token?: OnePasswordToken;
  truncated?: boolean;
};

export type OnePasswordRemoveInput = { [key: string]: unknown };

export type OnePasswordRemoveOutput = {
  next?: string;
  ok: true;
  truncated?: boolean;
};

export type OnePasswordSetInput = {
  /** The caller's service account token sealed to each machine agents run on. */
  sealed: ClaudeSeal[];
};

export type OnePasswordSetOutput = {
  /** Machines whose node doesn't hold it (offline when it was saved): save it again while they are online. */
  missingOn?: MachineId[];
  next?: string;
  token: OnePasswordToken;
  truncated?: boolean;
};

/** The last Test of a token: the vaults it reads, listed with the 1Password SDK on one machine. */
export type OnePasswordTest = {
  at: Timestamp;
  /** What went wrong, in plain words with the token masked; absent when it worked. */
  error?: string;
  machineId: MachineId;
  ok: boolean;
  /** The names of the vaults it can read. */
  vaults?: string[];
};

export type OnePasswordTestInput = {
  /** Where to try it; default: the first machine online that holds it. */
  machineId?: MachineId;
};

export type OnePasswordTestOutput = {
  next?: string;
  test: OnePasswordTest;
  truncated?: boolean;
};

/** A person's saved token: never the token, only where it is. */
export type OnePasswordToken = {
  lastTest?: OnePasswordTest;
  savedAt: Timestamp;
  /** Each machine whose node holds it. Work on a machine missing here has no token from the person. */
  sealedOn: ClaudeSealedOn[];
};

export type OpItemReference = string;

export type OpReference = string;

/** One order (workstream) as the board shows it. */
export type OrderCard = {
  createdAt: Timestamp;
  /** Active first, then newest; finished lanes are left out on the board. */
  lanes: AgentLane[];
  /** Open asks for it. */
  needsYou: number;
  /** The lead's headline. */
  next?: string;
  phase: OrderPhase;
  /** "3 working", "#212 in CI", "1 question". */
  phaseDetail?: string;
  projectRef: ProjectRef;
  prs: PrRef[];
  /** Agents done, failed or cancelled, of `total`. */
  settled: number;
  state: WorkstreamState;
  title: string;
  total: number;
  updatedAt: Timestamp;
  workstreamId: WorkstreamId;
};

/** An agent's or an order's name, and its bot. */
export type NameOf = {
  /** T<n> or W<n>, as asked. */
  id: string;
  projectRef: ProjectRef;
  /** An agent's title as task_get gives it, an order's as its card shows it. */
  title: string;
};

export type NamesGetInput = {
  /** Agents (T<n>) and orders (W<n>), at most 500. */
  ids: string[];
};

export type NamesGetOutput = {
  /** The ones the caller may read, in the order asked; one it doesn't know or may not read is left out. */
  names: NameOf[];
  next?: string;
  truncated?: boolean;
};

export type OrderGetInput = {
  workstreamId: WorkstreamId;
};

export type OrderGetOutput = {
  /** Active decisions scoped to it. Absent from older hubs. */
  decisions?: Decision[];
  /** Newest first. */
  doneLanes: AgentLane[];
  /** Its project's lead (shared by every order of the project); absent when the project has none. */
  lead?: AgentLane;
  next?: string;
  order: OrderCard;
  /** Its open secret and approval requests. */
  requests: HumanRequest[];
  /** Its steers (to the lead or one of its tasks) with their receipts, newest first. Absent from older hubs. */
  steers?: Steer[];
  truncated?: boolean;
  /** Its record: the brief and its done-when. Absent from older hubs. */
  workstream?: Workstream;
};

/** An order's phase: the first match in this order wins, and the board sorts by it. */
export type OrderPhase =
  | "stopped"
  | "done"
  | "waiting_on_you"
  | "working"
  | "reviewing"
  | "merging"
  | "queued"
  | "planning"
  | "idle";

/** Timed changes by merge date, inclusive in the viewer's zone. Both durations are absent when `n` is zero. */
export type OrderToMergedBucket = {
  from: LocalDate;
  /** Of `n`, those timed from order opening instead of the request. */
  fromOpened: number;
  medianMs?: number;
  n: number;
  /** Nearest rank over the changes, not the days. */
  p90Ms?: number;
  to: LocalDate;
};

/** Time from request (or order opening) to merge. Each timed train or fleetd-by-hand change counts, even on the same order. */
export type OrderToMergedTile = {
  /** Of `n`, those timed from when the lead opened the order rather than when the person asked. */
  fromOpened: number;
  /** Absent when `n` is 0. */
  medianMs?: number;
  n: number;
  /** Landed changes with no order (`outside`, `direct`), shown as "n merged with no order". */
  noOrder: number;
  p90Ms?: number;
  /** PR opened to merged over every PR of every route, for a like-for-like comparison. */
  prOpenMedianMs?: number;
  previousFromOpened?: number;
  previousMedianMs?: number;
  /** Absent when the previous period isn't known or on older hubs; zero when known but no changes were timed. */
  previousN?: number;
  previousP90Ms?: number;
  /** When known, the preceding period at the same bucket width, starting on its own first day. */
  previousTrend?: OrderToMergedBucket[];
  spark: SparkPoint[];
  /** All observations before the merge list cap, daily through 31 days, then in groups of seven days from the first. */
  trend?: OrderToMergedBucket[];
};

export type OrdersBoardInput = {
  includeDoneSince?: Timestamp;
  projectRef?: ProjectRef;
};

export type OrdersBoardOutput = {
  at: Timestamp;
  next?: string;
  /** By phase, then most recently updated. */
  orders: OrderCard[];
  trains: TrainLive[];
  truncated?: boolean;
};

export type PairCodeCreateInput = {
  hubUrl?: string;
};

export type PairCodeCreateOutput = {
  /** `XXXX-XXXX`, single use: entered in the phone's pairing screen with `hubUrl`. */
  code: string;
  expiresAt: Timestamp;
  /** Where the phone reaches the hub: never a loopback address. */
  hubUrl: string;
  /** `fleetd://pair?hub=<hubUrl, URL-encoded>&code=<code>`, shown as the QR. */
  link: string;
  next?: string;
  truncated?: boolean;
};

export type ParkedCounts = {
  leads: number;
  tasks: number;
};

/** Full lowercase hex patch id, 40 or 64 characters */
export type PatchId = string;

export type PathSegment = {
  cat: Category;
  endMs: number;
  kind: SpanKind;
  label?: string;
  lane: string;
  /** Absent on a "nothing running" gap. */
  spanId?: number;
  startMs: number;
};

/**
 * The card a project pays with: a vault card, or a Credit Card item in its person's 1Password. Only the reference is
 * kept.
 */
export type PaymentCard = {
  brand?: CardBrand;
  /** A vault card's label, brand and last four digits, as the hub reads them: `Visa (Personal)`, `visa`, `4242`. */
  label?: string;
  last4?: CardLast4;
  ref: CardRef;
};

export type KnownPeopleChange =
  | "invited"
  | "joined"
  | "invite_revoked"
  | "renamed"
  | "role_changed"
  | "removed"
  | "device_revoked"
  | "account_removed"
  | "picture_changed";
/** KnownPeopleChange, or a value from a newer hub. */
export type PeopleChange = KnownPeopleChange | (string & {});

/** `people.changed`. */
export type PeopleChangedData = {
  /** Who made the change; absent for the hub machine's own CLI and for a device joining. */
  by?: PersonRef;
  change: PeopleChange;
  inviteId?: InviteId;
  keyId?: string;
  /** Whom it is about. */
  person: PersonRef;
};

/**
 * `project.access`: who may see the bot changed. An app needs to do nothing with it: a snapshot follows on its own to
 * everyone whose bots changed.
 */
export type ProjectAccessData = {
  /** For chosen people; false: open to everyone. */
  limited: boolean;
  projectRef: ProjectRef;
};

export type PeopleListInput = {
  /** Removed people too. */
  includeRemoved?: boolean;
};

export type PeopleListOutput = {
  /** Human keys, each with its person, oldest first; revoked ones left out. */
  devices: AgentKeyInfo[];
  /** Open invites, newest first. */
  invites: Invite[];
  /** The caller's person; absent for an agent key. */
  me?: PersonId;
  next?: string;
  people: Person[];
  /** The device this call came from: the caller's own key. Absent for an agent key, and from older hubs. */
  thisDevice?: string;
  truncated?: boolean;
};

export type Period = {
  since: Timestamp;
  until: Timestamp;
};

/** The numbers of one period, for a comparison. */
export type PeriodBreakdown = {
  agentMs: number;
  byCategory: CategoryTotal[];
  since: Timestamp;
  until: Timestamp;
  wallMs: number;
};

export type Person = {
  /** Their picture's id (person_avatar_get), which changes with each new picture; absent while their initials show. */
  avatar?: string;
  createdAt: Timestamp;
  name: string;
  personId: PersonId;
  /** Removed people keep their id and name, so what they did still names them; their devices are revoked. */
  removedAt?: Timestamp;
  role: HubRole;
};

export type PersonAvatarGetInput = {
  personId: PersonId;
};

export type PersonAvatarSetInput = {
  /** The picture, uploaded with attachment_put (png, jpeg or webp). Absent removes the picture: the initials again. */
  attachmentId?: AttachmentId;
  /** The square of it to keep; absent: the largest square in its middle. Clamped to the picture. */
  crop?: AvatarCrop;
};

export type PersonAvatarSetOutput = {
  next?: string;
  person: Person;
  truncated?: boolean;
};

/** One person's Claude setup. */
export type PersonClaude = {
  /** Each of their Claude accounts, the first (subscription) first, with how much room it has left. */
  accounts?: ClaudeAccountRow[];
  /** Absent: their subscription once connected, else the hub's API. */
  choice?: ClaudeChoice;
  /** Whether the hub's API is theirs to use: it is set up, and they administer the hub or members may use it. */
  mayUseHubApi: boolean;
  person: PersonRef;
  /** What the orders they start run on now. */
  runsOn: ClaudeRunsOn;
  subscription?: ClaudeSubscription;
};

/** One person's setup on a model provider, as PersonClaude is for Claude. */
export type PersonModel = {
  accounts?: ClaudeAccountRow[];
  /** Absent: their own sign-in once connected, else the workspace's key. */
  choice?: ClaudeChoice;
  /** Whether the workspace's key is theirs to use: it is saved, and they administer the workspace or members may use it. */
  mayUseHubApi: boolean;
  person: PersonRef;
  /** What the orders they start run on now, on the provider. */
  runsOn: ClaudeRunsOn;
  subscription?: ModelSubscription;
};

/** One person's GitHub, as an owner or admin sees it on People: absent `account` until they connect. */
export type PersonGithub = {
  account?: GithubAccount;
  person: PersonRef;
};

export type PersonId = string;

export type PersonNameSetInput = {
  /** Cleaned as an invite's is: trimmed, control characters dropped. Empty after that is refused. */
  name: string;
};

export type PersonNameSetOutput = {
  next?: string;
  person: Person;
  truncated?: boolean;
};

/**
 * Who did something, with their name at the time: on chat messages, approvals, secrets, decisions and checklist
 * changes.
 */
export type PersonRef = {
  name: string;
  personId: PersonId;
};

/** Leaving the workspace yourself: the caller's own person, from one of their devices. */
export type PersonLeaveInput = { [key: string]: unknown };

export type PersonRemoveInput = {
  personId: PersonId;
};

export type PersonRemoveOutput = {
  next?: string;
  person: Person;
  /** Devices revoked. */
  revoked: number;
  truncated?: boolean;
};

export type PersonSetInput = {
  name?: string;
  personId: PersonId;
  role?: HubRole;
};

export type PersonSetOutput = {
  next?: string;
  person: Person;
  truncated?: boolean;
};

export type PkceVerifier = string;

/** A `{{name}}` the code fills in. A required one missing from an edit gets a warning. */
export type Placeholder = {
  description: string;
  name: string;
  required: boolean;
};

/** Who wrote the PR: fleetd's agent when one did, and the GitHub account it was opened from. */
export type PrAuthor = {
  /** The writing agent's lane in the agents view. */
  laneId?: string;
  /** GitHub login; absent when GitHub wasn't reached. */
  login?: string;
  profile?: ProfileName;
  role?: AgentRole;
  taskId?: TaskId;
  /** Its session, for `agent_work`. */
  threadRef?: ThreadRef;
  /** The agent's task title. */
  title?: string;
};

/** A pull request: the client fills in its live state (title, checks, review, merged) from the hub. */
export type PrBlock = {
  number: number;
  repo: GitRepo;
  /** Shown until the live title is known. */
  title?: string;
};

/** One check run or commit status on the head. fleetd's own merge statuses are left out: `queue` says the same. */
export type PrCheck = {
  completedAt?: Timestamp;
  /** GitHub's conclusion as given, lowercased ("success", "failure", "skipped", "timed_out"…). */
  conclusion?: string;
  name: string;
  startedAt?: Timestamp;
  state: ChecksState;
  url?: string;
};

/** One PR on a train strip. */
export type PrChip = {
  changeId: ChangeId;
  number: number;
  /** 0-based; absent for the head (being rebased, checked or merged) and for PRs merged today. */
  position?: number;
  state: ChangeState;
  url: GitPrUrl;
  workstreamId: WorkstreamId;
};

/** How a repo's changes land: through pull requests on its host, or by fleetd without them. */
export type KnownLanding = "pull_requests" | "fleetd";
/** KnownLanding, or a value from a newer hub. */
export type Landing = KnownLanding | (string & {});

/** What a person may do to a change. */
export type KnownChangeAct = "comment" | "hold" | "release" | "merge" | "urgent" | "withdraw" | "undo" | "open_on_host";
/** KnownChangeAct, or a value from a newer hub. */
export type ChangeAct = KnownChangeAct | (string & {});

/** How the changes of one of a bot's repos land. */
export type RepoLanding = {
  repo: GitRepo;
  how: Landing;
  /** The caller may change it: an owner or admin of the workspace. */
  canSet: boolean;
  /** Who chose it last; absent: nobody has. */
  set?: { at: Timestamp; by: PersonRef };
  /** Why "fleetd" can't be chosen now; absent: it can. */
  cant?: RepoLandingCant;
  /** What to show under the choice, a line each. */
  notes?: string[];
  /** Titles of the other bots with this repo: it changes for them too. */
  sharedWith?: string[];
};

/** Why a repo's changes can't land without pull requests now. */
export type RepoLandingCant = {
  /** `rule_needs_pr`, `other_rule`, `no_push`, `checks_dont_start`, `rules_unread` or `host`; others may come. */
  why: string;
  /** It in plain words, with the fix. */
  line: string;
  /** The page to fix it on. */
  url?: string;
};

/** Who did something to a change: one of these. */
export type ChangeWho = {
  person?: PersonRef;
  agent?: PrAuthor;
  /** An account on the git host nobody here is known by. */
  login?: string;
};

/** A hold on a change: it doesn't merge until a person lets it go. */
export type ChangeHold = {
  at: Timestamp;
  /** Absent when only its label on the host says it. */
  by?: ChangeWho;
  why?: string;
};

/** A conversation about a change, on a line of its diff or on the whole of it. */
export type ChangeThread = {
  id: string;
  /** Absent: on the whole change. */
  path?: string;
  line?: number;
  /** The first of several lines; `line` is the last. */
  startLine?: number;
  /** The side of the diff `line` counts on; absent: new. */
  side?: "old" | "new";
  /** Its line is gone from the diff. */
  outdated?: boolean;
  /** Absent while it is open; an open one of a person holds the change. `at` is absent when the host does not report when it was resolved. */
  resolved?: { at?: Timestamp; by: ChangeWho };
  /** Oldest first. */
  comments: ChangeComment[];
};

/** One comment of a thread. */
export type ChangeComment = {
  id: string;
  at: Timestamp;
  by: ChangeWho;
  /** Secrets are replaced by `[secret]`. */
  text: string;
};

/** What is kept of a change for good, and what its export holds. */
export type ChangeRecord = {
  writtenBy: ChangeWho;
  /** The person whose order it is. */
  orderedBy?: PersonRef;
  baseBranch: string;
  /** Every review it had, oldest first. */
  reviewers: ChangeReviewer[];
  /** The checks of the commit that landed, or of its newest one. */
  checks: ChangeCheck[];
  /** Who let it land: a person, or the rule by which fleetd did. */
  allowedBy?: { at: Timestamp; person?: PersonRef; rule?: string };
  /** Its commit on the base; `undoneBy` is the number of the change that took it out again. */
  landed?: { at: Timestamp; sha: CommitSha; undoneBy?: number };
  /** Oldest first. */
  history: ChangeStep[];
};

/** One review a change had. */
export type ChangeReviewer = {
  who: ChangeWho;
  model?: string;
  verdict: ReviewVerdictKind;
  at: Timestamp;
  /** The commit that was read. */
  headSha: CommitSha;
};

/** One check of a change, by the commit it ran on. */
export type ChangeCheck = {
  name: string;
  /** As the host says it ("success", "failure", "skipped"…), or "not_started". Only "success" is green. */
  result: string;
  sha: CommitSha;
  at?: Timestamp;
  url?: string;
};

/** One thing that happened to a change. */
export type ChangeStep = {
  at: Timestamp;
  /** Absent: fleetd itself. */
  who?: ChangeWho;
  /** Its kind, for an icon; others may come. */
  what: string;
  /** It in plain words. */
  text: string;
};

export type PrDiffInput = {
  limit?: number;
  number: number;
  offset?: number;
  path: string;
  repo: GitRepo;
};

export type PrDiffOutput = {
  headSha?: CommitSha;
  lines: DiffLine[];
  next?: string;
  /** Pass back as `offset` for the next page; absent on the last. */
  nextOffset?: number;
  /** GitHub shows no diff for this file (binary, or too large). */
  noDiff?: boolean;
  /** Lines in the file's diff. */
  total: number;
  truncated?: boolean;
};

/** One changed file. */
export type PrFile = {
  additions: number;
  deletions: number;
  /** Lines `pr_diff` pages through; absent when GitHub shows no diff for it (binary, or too large). */
  diffLines?: number;
  /** Repo-relative; the new path of a rename. */
  path: string;
  /** A rename's old path. */
  previousPath?: string;
  status: PrFileStatus;
};

export type KnownPrFileStatus = "added" | "modified" | "removed" | "renamed" | "copied" | "changed" | "unchanged";
/** KnownPrFileStatus, or a value from a newer hub. */
export type PrFileStatus = KnownPrFileStatus | (string & {});

export type PrFilesInput = {
  number: number;
  offset?: number;
  repo: GitRepo;
};

export type PrFilesOutput = {
  files: PrFile[];
  /** The head these files are of. */
  headSha?: CommitSha;
  next?: string;
  /** Pass back as `offset` for the next page; absent on the last. */
  nextOffset?: number;
  /** Changed files in the PR. */
  total: number;
  truncated?: boolean;
};

export type PrGetInput = {
  number: number;
  repo: GitRepo;
  /** Include the change's threads and comments (reads GitHub for a PR when true). */
  threads?: boolean;
};

export type PrGetOutput = {
  /** What the caller may do to it now. Absent from older hubs. */
  can?: ChangeAct[];
  /** Absent from older hubs. */
  record?: ChangeRecord;
  /** What people and agents said on it, oldest first. Absent from older hubs. */
  threads?: ChangeThread[];
  additions?: number;
  baseBranch?: string;
  /** The PR's description, at most 8000 characters. Secrets are replaced by `[secret]`. */
  body: string;
  changedFiles?: number;
  checks: PrCheck[];
  deletions?: number;
  githubError?: string;
  headSha?: CommitSha;
  /** Its moves through the merge queue, newest first. */
  history: PrQueueStep[];
  links: PrLinks;
  next?: string;
  pr: PrRow;
  reviewAssignment?: ReviewAssignment;
  /** Newest first: agent verdicts and people's reviews. */
  reviews: PrReviewEntry[];
  truncated?: boolean;
};

export type KnownPrHeldFor = "person" | "hold" | "approval" | "review" | "rules";
/**
 * Who a PR the merge train leaves alone waits for: a person to merge it (its bot's Who merges
 * and risk rules), its `hold` label to come off, an approval, its base's rules, or a review limit choice
 * (`review_choose`). KnownPrHeldFor, or a value from a newer hub.
 */
export type PrHeldFor = KnownPrHeldFor | (string & {});

export type KnownPrCouncilVerdict = "approved" | "fixing" | "needs-you" | "reviewing";
/** The council's overall verdict for a PR. KnownPrCouncilVerdict, or a value from a newer hub. */
export type PrCouncilVerdict = KnownPrCouncilVerdict | (string & {});

export type KnownPrCouncilLaneVerdict = "approved" | "blocked" | "reviewing";
/** One reviewer lane's verdict on the current round. KnownPrCouncilLaneVerdict, or a value from a newer hub. */
export type PrCouncilLaneVerdict = KnownPrCouncilLaneVerdict | (string & {});

export type KnownPrCouncilBucket = "must" | "followup" | "note";
/** What happens to a merged finding: must fix holds the PR, follow-up becomes a task, note folds. KnownPrCouncilBucket, or a value from a newer hub. */
export type PrCouncilBucket = KnownPrCouncilBucket | (string & {});

export type KnownPrCouncilFindingState = "open" | "fixed";
/** Whether a must-fix finding is still open or fixed in a later round. KnownPrCouncilFindingState, or a value from a newer hub. */
export type PrCouncilFindingState = KnownPrCouncilFindingState | (string & {});

export type KnownPrCouncilLimit = "rounds";
/** Which review limit stopped the PR for a choice. KnownPrCouncilLimit, or a value from a newer hub. */
export type PrCouncilLimit = KnownPrCouncilLimit | (string & {});

export type KnownReviewChoice = "round" | "merge";
/** A choice on a PR whose review stopped at a limit (`review_choose`). KnownReviewChoice, or a value from a newer hub. */
export type ReviewChoice = KnownReviewChoice | (string & {});

/** One assigned reviewer in the current round. */
export type PrCouncilLane = {
  taskId?: TaskId;
  effort?: Effort;
  /** Company display name: "Claude", "Google Antigravity", "OpenAI". */
  company: string;
  /** Model short name: "Opus 5.5", "Gemini 4 Neon", "GPT-6.2 Sol". */
  model: string;
  verdict: PrCouncilLaneVerdict;
};

/** How a single-company finding was proven: a failing test or another company's model check. */
export type PrCouncilProof = {
  command?: string;
  kind: "test" | "check";
  test?: string;
  url?: string;
};

/** One finding after the deterministic merge pass. */
export type PrCouncilFinding = {
  /** "Fixed", "Back after 2 fixes", or the follow-up task title. */
  after?: string;
  /** Formatted location ("src/tax/apply.ts:57"); absent when the finding named no path. */
  at?: string;
  bucket: PrCouncilBucket;
  /** Which models found it, "Proven by a failing test", or "Outside the brief". */
  by: string;
  claim: string;
  endLine?: number;
  line?: number;
  /** Full file path relative to the repo root, for filename:line + full path hover. */
  path?: string;
  proof?: PrCouncilProof;
  /** For `must` findings: whether it is still open or fixed in a later round. */
  state?: PrCouncilFindingState;
  /** For `followup` findings: the task id once filed. */
  taskId?: TaskId;
};

/** One choice button offered when a review stopped at the round limit. */
export type PrCouncilChoice = {
  id: ReviewChoice;
  label: string;
  personOnly?: boolean;
};

/** Why the review stopped at a limit, and the choices available. */
export type PrCouncilAsk = {
  choices: PrCouncilChoice[];
  limit: PrCouncilLimit;
  revision?: string;
  why: string;
};

/** One unified review verdict for a PR, replacing the clipped review text walls. */
export type PrCouncil = {
  /** The stored decision matches this revision and its review plan. Absent on older hubs. */
  current?: true;
  ask?: PrCouncilAsk;
  findings: PrCouncilFinding[];
  lanes: PrCouncilLane[];
  /** The one line a person reads. */
  line: string;
  round: number;
  rounds: number;
  /** Short verdict for a chat card or PR list row. */
  short: string;
  verdict: PrCouncilVerdict;
};

export type PrCommentInput = {
  /** Idempotency key: a retried call with the same id returns the posted comment without posting twice. */
  clientRequestId?: string;
  /** Head of the displayed diff when starting a line comment on a fleetd change. */
  headSha?: CommitSha;
  /** Last (or only) line of the comment on `path`. */
  line?: number;
  number: number;
  /** Repo-relative file path for a line or range comment; omit for a general comment or a reply. */
  path?: string;
  /** Thread id to reply to; omit for a new comment. */
  replyTo?: string;
  repo: GitRepo;
  /** Side of the diff `line` counts on; absent: new. */
  side?: "old" | "new";
  /** First line of a multi-line comment on `path`; `line` is the last. */
  startLine?: number;
  text: string;
};

export type PrCommentOutput = {
  comment: ChangeComment;
  next?: string;
  thread: ChangeThread;
  truncated?: boolean;
};

export type PrThreadResolveInput = {
  number: number;
  repo: GitRepo;
  resolved: boolean;
  thread: string;
};

export type PrThreadResolveOutput = {
  next?: string;
  thread: ChangeThread;
  truncated?: boolean;
};

/** A person merges a PR that waits for one (`PrQueue.canMerge`): the merge train does it for them, with every check it makes. */
export type PrMergeInput = {
  number: number;
  repo: GitRepo;
};

export type PrMergeOutput = {
  asked: true;
  next?: string;
  truncated?: boolean;
};

export type PrHoldInput = {
  number: number;
  repo: GitRepo;
  hold: boolean;
  why?: string;
};

export type PrHoldOutput = {
  ok: boolean;
};

export type PrWithdrawInput = {
  number: number;
  repo: GitRepo;
  why?: string;
};

export type PrWithdrawOutput = {
  ok: boolean;
};

export type PrUndoInput = {
  number: number;
  repo: GitRepo;
};

export type PrUndoOutput = {
  number: number;
  repo: GitRepo;
};

export type PrOpenOnHostInput = {
  number: number;
  repo: GitRepo;
};

export type PrOpenOnHostOutput = {
  url: GitPrUrl;
};

export type PrPriorityInput = {
  number: number;
  repo: GitRepo;
  urgent: boolean;
};

export type PrPriorityOutput = {
  next?: string;
  truncated?: boolean;
  urgent: boolean;
};

export type ReviewSlot = {
  effort: Effort;
  mandate?: "required" | "exact";
  model: ModelName;
  speed?: KnownAiSpeed;
};

export type ReviewAssignment = {
  headSha: CommitSha;
  models: AiModel[];
  reviewers: ReviewSlot[];
  revision: string;
};

export type ReviewAmendInput = {
  confirm: true;
  headSha: CommitSha;
  number: number;
  repo: GitRepo;
  reviewers: ReviewSlot[];
  revision: string;
};

export type ReviewAmendOutput = {
  next: string;
};

export type ReviewChooseInput = {
  choice: ReviewChoice;
  number: number;
  repo: GitRepo;
  revision?: string;
};

export type ReviewChooseOutput = {
  choice: ReviewChoice;
  council: PrCouncil;
  next?: string;
  truncated?: boolean;
};

export type PrLinks = {
  checks: string;
  files: string;
  /** The squash commit on the base, once merged. */
  mergeCommit?: string;
  pr: GitPrUrl;
};

export type PrListInput = {
  closedSince?: Timestamp;
  cursor?: string;
  projectRef: ProjectRef;
};

export type PrListOutput = {
  at: Timestamp;
  /** GitHub couldn't be reached: the list holds only the PRs fleetd records, without checks. Why, and what to do. */
  githubError?: string;
  next?: string;
  /** There are more rows: pass it as cursor for the next page. */
  nextCursor?: string;
  prs: PrRow[];
  truncated?: boolean;
};

/** Where the PR stands in fleetd's merge queue. Absent from a PR fleetd doesn't land. */
export type PrQueue = {
  /** Who pressed Merge on it in the app, while the train merges it for them. */
  askedBy?: PersonRef;
  /** It is reviewed, its checks pass and it waits only for a person to merge it, who the caller is: `pr_merge` does. Absent on older hubs. */
  canMerge?: true;
  changeId: ChangeId;
  /** Set while a hold keeps the change out of the line, with no position. */
  heldFor?: PrHeldFor;
  /** PRs waiting in the same line, none that waits for a person among them. */
  length: number;
  /** Where people merge its bot's PRs: which of its rules decided who merges it, in words. */
  mergeRule?: string;
  /** 0-based place in the line; absent when not waiting in it, as for a PR that waits for a person. */
  position?: number;
  /** Why the change is on hold or was sent back, including any rule preventing it from landing. */
  reason?: string;
  state: ChangeState;
};

/** One move of the PR through the merge queue. */
export type PrQueueStep = {
  at: Timestamp;
  from: ChangeState;
  to: ChangeState;
};

/** One PR of an order. */
export type PrRef = {
  changeId: ChangeId;
  number: number;
  /** 0-based place in its train's queue; absent when not queued. */
  position?: number;
  repo: GitRepo;
  /** Clean reviews of the current patch. */
  reviewsDone: number;
  /** One for every PR the train lands. */
  reviewsNeeded: number;
  state: ChangeState;
  /** The task that opened it (its writer), when the hub knows: the board groups the PR's checkers under it. */
  taskId?: TaskId;
  url: GitPrUrl;
};

/** One review: an agent's verdict with its findings, or a person's review on GitHub. */
export type PrReviewEntry = {
  /** The reviewing agent (reviewer or QA); absent for a person's review. */
  agent?: PrAuthor;
  at: Timestamp;
  /** Findings that must be fixed before merging; agent reviews only. */
  blocking?: number;
  /** It reviewed the PR's current change (an agent review stays current across a rebase that changes nothing). */
  current: boolean;
  /** GitHub login of a person's review. */
  login?: string;
  nonBlocking?: number;
  /** The agent's findings, or the person's review text. Secrets are replaced by `[secret]`. */
  text: string;
  verdict: ReviewVerdictKind;
};

/** One PR as the list shows it. */
export type PrRow = {
  /** Absent: nothing holds it. */
  hold?: ChangeHold;
  /** The pull request a change of fleetd's own was opened as on its host. */
  hostPr?: { number: number; url: GitPrUrl };
  author: PrAuthor;
  /** Its head branch. */
  branch?: string;
  /** Absent when GitHub wasn't reached. */
  checks?: ChecksSummary;
  /** One unified council verdict for the PR; absent before fleetd reviews it. */
  council?: PrCouncil;
  createdAt: Timestamp;
  mergedAt?: Timestamp;
  number: number;
  queue?: PrQueue;
  repo: GitRepo;
  review: ReviewSummary;
  state: PrState;
  /** GitHub's title; the writing agent's task title when GitHub wasn't reached. */
  title: string;
  updatedAt: Timestamp;
  /** True while a person marked this PR urgent in the merge train. */
  urgent?: boolean;
  url: GitPrUrl;
  /** The work it belongs to, when fleetd's agents wrote it. */
  workstreamId?: WorkstreamId;
};

/** The PR on GitHub. */
export type KnownPrState = "open" | "draft" | "merged" | "closed";
/** KnownPrState, or a value from a newer hub. */
export type PrState = KnownPrState | (string & {});

/**
 * One task profile (Settings › Hub › Providers): what an agent on it runs on. Exactly one is the hub's default, which
 * every project allows and every review and claude's helper calls run on; leads start on the one marked `lead`, or on
 * the default when none is.
 */
export type Profile = {
  default: boolean;
  effort: Effort;
  /** Its model's fast mode (Claude Code's `fastMode`, OpenAI's Fast), only on a model that has it. */
  fast: boolean;
  id: number;
  /** Leads start on it (Lead runs on). At most one is; none: leads start on the default. */
  lead?: boolean;
  model: ModelName;
  name: ProfileName;
  /**
   * @deprecated Always "": profiles have no note of their own since Which profile for what
   * (`ProfilesListOutput.guide`). Sent only for apps from before it, which read it.
   */
  note?: string;
  /**
   * Set by the hub: claude refused `model`, so its agents run on the runner's own model until a person sets the
   * model again. What claude said, and where.
   */
  refused?: string;
  /** Its model's Ultrafast speed (OpenAI's `ultrafast` service tier), only on a model that has it; `fast` is then false. */
  ultrafast?: true;
  updatedAt: Timestamp;
};

export type ProfileCreateInput = {
  /** Makes it the hub's default. */
  default?: boolean;
  effort: Effort;
  fast?: boolean;
  /** Makes it the one leads start on. */
  lead?: boolean;
  model: ModelName;
  name: ProfileName;
  /** @deprecated Ignored: profiles have no note of their own since Which profile for what. Apps from before it send it. */
  note?: string;
};

export type ProfileCreateOutput = {
  next?: string;
  profile: Profile;
  truncated?: boolean;
};

export type ProfileDeleteInput = {
  id: number;
};

export type ProfileDeleteOutput = {
  next?: string;
  ok: true;
  truncated?: boolean;
};

/** A model a profile may pick (`profiles_list`). */
export type ProfileModel = {
  displayName?: string;
  /** The reasoning levels it takes, lowest first, none for a model without effort; absent from older hubs (`efforts`
   * in the app's shared/efforts.ts). */
  efforts?: Effort[];
  /** Claude Code offers fast mode on it. */
  fast: boolean;
  id: ModelName;
};

export type ProfileName = string;

/**
 * One task profile's part of a scope's agent time and usage, from the spans kept (`coverage.detailSince` on): the
 * tasks that ran on it, and the lead's spans under the default profile they ran on.
 */
export type ProfileTotal = {
  /** Exclusive agent time. */
  agentMs: number;
  /** The model's part of it. */
  modelMs: number;
  /** What the runner reported for its messages. */
  outputTokens: number;
  profile: ProfileName;
};

export type ProfileUpdateInput = {
  /** True makes it the hub's default; the default can't be unset, only replaced. */
  default?: boolean;
  effort?: Effort;
  fast?: boolean;
  id: number;
  /**
   * True makes it the one leads run on, each switching at its next idle moment; false (on that one) or true on the default
   * has leads run on the default again.
   */
  lead?: boolean;
  /** Setting the model again clears a refusal. */
  model?: ModelName;
  /** A rename: the tasks not yet ended move to the new name; ended ones keep the old in their history. */
  name?: ProfileName;
  /** @deprecated Ignored: profiles have no note of their own since Which profile for what. Apps from before it send it. */
  note?: string;
};

export type ProfileUpdateOutput = {
  next?: string;
  profile: Profile;
  truncated?: boolean;
};

export type ProfilesGuideSetInput = {
  /** The workspace's "Which profile for what", whole; "" clears it. */
  guide: string;
};

export type ProfilesGuideSetOutput = {
  guide: string;
  next?: string;
  truncated?: boolean;
};

export type ProfilesListInput = {
  /** A project: also which profiles it allows. */
  projectRef?: ProjectRef;
};

export type ProfilesListOutput = {
  /** With projectRef: the profiles it allows, the default first. */
  allowed?: ProfileName[];
  /** Every level Claude Code's `--effort` takes; a model without one runs the nearest below (each model's own:
   * `ProfileModel.efforts`). */
  efforts: Effort[];
  /**
   * The workspace's "Which profile for what": the person's words on which profile to use for what, which each bot's lead
   * reads unless the bot has its own (`ProjectSettings.profileGuide`); "" when none. Absent from older hubs.
   */
  guide?: string;
  /** With projectRef: its lead's own profile (`project_set` leadProfile); absent: the hub's lead profile. */
  leadProfile?: ProfileName;
  /** With projectRef: its lead runs on another profile, or an edited one, than it would start on now. */
  leadRestart?: boolean;
  /** With projectRef: its lead was asked to restart (`project_set` leadRestart) and waits on its turn or its machine. */
  leadRestarting?: boolean;
  /** The models a profile may pick. */
  models: ProfileModel[];
  modelsFrom: ModelSource;
  next?: string;
  /** The default first, then by name. */
  profiles: Profile[];
  truncated?: boolean;
};

/** `HubEvent.data` on `project.add_failed`: a clone that was accepted, then failed. */
export type ProjectAddFailedData = {
  addId: string;
  code: ProjectProblemCode;
  fix?: string;
  message: string;
  path: string;
  repo?: GitRepo;
};

export type ProjectAddInput = {
  /**
   * Make a new folder for the project first: at `path`, else `<projectsRoot>/<name from title>`. An empty folder
   * already there is taken; one holding anything is refused.
   */
  create?: boolean;
  /** With `url`: clone here instead of `<cloneRoot>/<name>`. */
  dest?: string;
  dryRun?: boolean;
  /** With `create`: false keeps the new folder plain, with no git. Absent: a git repo with an empty first commit, so agents can write there. */
  gitInit?: boolean;
  /**
   * A new bot's lead says hello by default. True waits for a repo if one isn't attached yet; false skips the hello.
   */
  intro?: boolean;
  /**
   * A new bot's lead starts on this profile, any of the workspace's, and its agents may run on it too (`project_set`
   * leadProfile and profiles), from its first turn. Ignored for a bot that was there already.
   */
  leadProfile?: ProfileName;
  /** Absent: the best worker (see `project_discover.best`). */
  machineId?: MachineId;
  path?: string;
  /** Absent means the directory's name. */
  title?: string;
  /** A GitHub URL, `git@github.com:o/r.git`, or `owner/repo`. */
  url?: string;
  /** With `url`: when the destination is already a checkout of the same repository, add it instead of failing. */
  useExisting?: boolean;
};

export type ProjectAddOutput = {
  /** A clone was started: its `project.clone_progress`, `project.added` and `project.add_failed` events carry it. */
  addId?: string;
  /** A dry run with url: where it would clone, and whether that folder already holds a checkout. */
  clone?: CloneTarget;
  /** False when the directory was already a project (it is renamed when a title is given), and in a dry run. */
  created: boolean;
  /** For a path, at once; for a clone, on `project.added`; for a dry run, the repository's facts. */
  inspect?: ProjectInspect;
  machineId: MachineId;
  next?: string;
  /** The project's directory (the clone's destination for a url). */
  path: string;
  /** Absent while a clone runs: `project.added` carries it. */
  projectId?: ProjectId;
  truncated?: boolean;
};

/** `HubEvent.data` on `project.added`, for every add (a path or a clone). */
export type ProjectAddedData = {
  /** Absent when the add registered an existing directory. */
  addId?: string;
  /** False when the directory was already a project. */
  created: boolean;
  /** Which hello the lead owes if it couldn't start at creation. */
  hello?: "first" | "later";
  /** Long lists are cut so the event fits the log's 2 KB of data; `project_add` with `dryRun` returns them whole. */
  inspect: ProjectInspect;
  /** Made with `intro`: wait for the bot's first repo before saying hello. */
  intro?: boolean;
  path: string;
  title: string;
};

/** A project's approval settings: its mode, and the checker's model and effort. */
export type ProjectApprovals = {
  /** Always true now; kept for older apps, which offered "Use the default" when it was false. */
  defaults: boolean;
  effort: Effort;
  mode: ApprovalMode;
  /**
   * The checker's model: always [`CHECKER_MODEL`] since W467, which dropped the per-project pick. Kept, with
   * `effort`, for older phones, which showed them.
   */
  model: ModelName;
};

export type ProjectApprovalsInput = {
  /** The page's end: the `older` of the page before. Absent: from the newest. */
  before?: number;
  /** How many of the log to answer; absent, `AUTO_APPROVED_MAX` (what older apps read). */
  limit?: number;
  machineId: MachineId;
  projectId: ProjectId;
};

export type ProjectApprovalsOutput = {
  approvals: ProjectApprovals;
  /** Newest first, at most `limit`. */
  log: AutoApproved[];
  next?: string;
  /** Where the next older page starts (pass it as `before`); absent once `log` reaches the oldest. */
  older?: number;
  /** How many the whole log holds. Absent from older hubs. */
  total?: number;
  truncated?: boolean;
};

export type ProjectApprovalsSetInput = {
  /** Ignored, as `model` is. */
  effort?: Effort;
  machineId: MachineId;
  mode: ApprovalMode;
  /** Ignored: the checker always runs on the hub's default model. Taken so an older app's call still works. */
  model?: ModelName;
  projectId: ProjectId;
};

export type ProjectApprovalsSetOutput = {
  approvals: ProjectApprovals;
  next?: string;
  truncated?: boolean;
};

export type ProjectArchiveInput = {
  /** False brings an archived project back. Default true. */
  archived?: boolean;
  machineId: MachineId;
  projectId: ProjectId;
};

export type ProjectArchiveOutput = {
  next?: string;
  project: ProjectSummary;
  truncated?: boolean;
};

/**
 * One ask in `project_asks` (the app's read of a project's asked work): where it went, its words, and the orders opened
 * for it.
 */
export type ProjectAsk = {
  at: Timestamp;
  handle: AskHandle;
  orders: ProjectAskOrder[];
  /** The project's words, without the line telling the lead about the handle. */
  text: string;
  to: ProjectRef;
  toTitle: string;
};

/** An order opened for an ask, as it stands now. */
export type ProjectAskOrder = {
  /** The lead's latest one-line headline for it. */
  headline?: string;
  /** True once a PR of it merged; absent otherwise. */
  merged?: boolean;
  state: WorkstreamState;
  title: string;
  workstreamId: WorkstreamId;
};

export type ProjectAsksInput = {
  /** The project. */
  project: ProjectRef;
};

export type ProjectAsksOutput = {
  asks: ProjectAsk[];
  next?: string;
  project: ProjectRef;
  truncated?: boolean;
};

export type ProjectAvatarGetInput = {
  machineId: MachineId;
  projectId: ProjectId;
};

export type ProjectAvatarGetOutput = {
  /** The picture's id, as the project's summary names it in `avatar`. */
  avatar: string;
  /** Standard base64. */
  dataB64: string;
  /** Always image/jpeg. */
  mime: AttachmentMime;
  next?: string;
  truncated?: boolean;
};

export type ProjectAvatarSetInput = {
  /** The picture, uploaded with attachment_put (png, jpeg or webp). Absent removes the picture: the letters again. */
  attachmentId?: AttachmentId;
  /** The square of it to keep; absent: the largest square in its middle. Clamped to the picture. */
  crop?: AvatarCrop;
  machineId: MachineId;
  projectId: ProjectId;
};

export type ProjectAvatarSetOutput = {
  next?: string;
  project: ProjectSummary;
  truncated?: boolean;
};

export type ProjectCardSetInput = {
  /**
   * A vault card, `vault:V…`, or a Credit Card item, `op://<vault>/<item>`, as onepassword_cards lists it (imported
   * into the vault, then set); absent: the project has no card.
   */
  card?: CardRef;
  machineId: MachineId;
  projectId: ProjectId;
};

export type ProjectCardSetOutput = {
  card?: PaymentCard;
  next?: string;
  truncated?: boolean;
};

/** One chat's state, for the sidebar and the status row. */
export type ProjectChatState = {
  lastMessageAt?: Timestamp;
  /** The newest message's `seq`; 0 for an empty chat. */
  lastSeq: number;
  /**
   * The lead's computer is asleep (fleetd cloud): the next message starts it before the lead reads it. Absent: awake,
   * or a hub whose leads never sleep.
   */
  leadAsleep?: boolean;
  /**
   * When the lead's latest turn ended, while it isn't mid-turn, on the hub's clock; the epoch when none is kept (no turn
   * yet, or one past the event log's retention). A person's message from before it was in the chat when a turn ended,
   * answered or not (a quiet turn). Absent: mid-turn, or an older hub.
   */
  leadIdleAt?: Timestamp;
  /** The lead is mid-turn. */
  leadWorking: boolean;
  orderWait?: string;
  /** The lead's last message waits for a human reply, or an inline item is open. */
  needsYou: boolean;
  /**
   * Who what waits is for, when `needsYou`: each open item's and each unanswered question's person. Absent: it waits on
   * everyone (something with no `for`, or an older hub).
   */
  needsYouFor?: PersonId[];
  /** The nudges still waiting to be seen, oldest first: what the app shows as "N to look at". Absent when none is. */
  nudges?: ChatOpenNudge[];
  /**
   * The inline items still open, oldest first, however far back: the chat may not have their page loaded. Absent
   * when none is (and from older hubs).
   */
  openItems?: ChatOpenItem[];
  projectRef: ProjectRef;
  /**
   * Where things stand, in the lead's own short line (`checklist`'s `status`): what the sidebar and the phone's chat list show
   * under the bot's name. Absent: none written, a person wrote since, or an older hub.
   */
  status?: ChatStatusLine;
  /**
   * How many of the project's changes are reviewed, green and wait for a person to merge them. Absent: none, or an older
   * hub.
   */
  toMerge?: number;
  /**
   * When the wait on the person's newest message ended without a lead reply (Stop, a failed turn, or a quiet turn that
   * didn't answer). Absent when none ended a wait.
   */
  waitEndedAt?: Timestamp;
  /**
   * Latest actionable failure notice that ended the person's wait (credit/auth failure, stalled/stuck lead, declined,
   * unanswered). Persisted on chat state so reloads and other devices still show what needs fixing until the person sends
   * again or the lead works/replies.
   */
  waitEndedNotice?: ChatWaitNotice;
};

/** The key a project was created with: its id, and the person's or device's name the key carries. */
export type ProjectCreator = {
  keyId: string;
  name: string;
};

export type ProjectDiscoverInput = {
  /** Include `gh repo list` (default true). */
  github?: boolean;
  /** Scan only this machine; absent: every machine. */
  machineId?: MachineId;
};

export type ProjectDiscoverOutput = {
  /** The machine a clone goes to by default: online, runner ready, fewest running threads. Absent: none is. */
  best?: MachineId;
  github: GitHubRepos;
  machines: MachineRepos[];
  next?: string;
  truncated?: boolean;
};

export type ProjectEnvSetInput = {
  machineId: MachineId;
  projectId: ProjectId;
  remove?: EnvVarName[];
  /** Variables to add or replace; a secret replaces a plain one of the same name and the other way round. */
  set?: EnvVarSet[];
};

export type ProjectEnvSetOutput = {
  env: ProjectEnvVar[];
  next?: string;
  truncated?: boolean;
};

/** One of a project's variables as the hub keeps it. A secret has no value here, only its fingerprint. */
export type ProjectEnvVar = {
  /** The value's size in bytes, a secret's too, for the project's total ([`ENV_TOTAL_MAX_BYTES`]). */
  bytes: number;
  /** A secret's: the first 8 hex characters of sha256 over its value, as the node computed it. */
  fingerprint?: SecretFingerprint;
  kind: EnvVarKind;
  name: EnvVarName;
  updatedAt: Timestamp;
  /** A plain variable's value. */
  value?: EnvValue;
};

export type ProjectFilesInput = {
  limit?: number;
  machineId: MachineId;
  projectId: ProjectId;
  query?: string;
};

export type ProjectFilesOutput = {
  next?: string;
  /** Repo-relative. */
  paths: string[];
  truncated?: boolean;
};

export type ProjectGetInput = {
  machineId?: MachineId;
  projectId?: ProjectId;
  /** Without projectId: only projects whose title or path contains it. */
  query?: string;
};

/** The projects, or one project's outcome (its fields at the top level). */
export type ProjectGetOutput = {
  asOf?: Timestamp;
  /** Absent until lead_start. */
  lead?: Lead;
  /** Hint for the next call. */
  next?: string;
  /** The profiles its agents may run on (`project_set`), the hub's default first; absent from older hubs. */
  profiles?: ProfileName[];
  project?: ProjectSummary;
  /** Without projectId: the projects. */
  projects?: ProjectSummary[];
  stale?: boolean;
  /** Absent until the project has a task. */
  taskCounts?: TaskCounts;
  /** Newest first. */
  tasks?: Task[];
  /** Newest activity first. Task threads are left out; they show under `tasks`. */
  threads?: ThreadSummary[];
  /** The merge trains of the project's repos; absent until one of its PRs was enqueued. */
  trains?: TrainState[];
  /** True when `threads`, `workstreams` or `tasks` was trimmed to its limit. */
  truncated?: boolean;
  /** Open workstreams (not done, stopped or failed), newest first. */
  workstreams?: Workstream[];
};

/**
 * A built-in icon: a soft-black being with a face of its own, on a round field of a pale tint of a color. The apps
 * draw it as vector shapes (app/desktop/src/shared/botAvatar.ts).
 */
export type ProjectIcon = {
  color: IconColor;
  face: IconFace;
};

export type ProjectIconSetInput = {
  icon: ProjectIcon;
  machineId: MachineId;
  projectId: ProjectId;
};

export type ProjectIconSetOutput = {
  next?: string;
  project: ProjectSummary;
  truncated?: boolean;
};

export type ProjectId = string;

export type ProjectImageRebuildInput = {
  machineId: MachineId;
  projectId: ProjectId;
  /** The repo whose image to build again; absent, or the project's own directory: the project's. */
  repo?: RepoName;
};

export type ProjectImageRebuildOutput = {
  /** The image now, building. */
  image: ComputerImage;
  next?: string;
  truncated?: boolean;
};

/** What a project's checkout or repository says: the default branch, CI and merge rules, and one line on what the lead will need. */
export type ProjectInspect = {
  ci: CiInfo;
  defaultBranch?: string;
  /** One line for a person, e.g. "no CI found: the merge train merges its PRs on their review alone until the repo has CI". */
  leadNeeds: string;
  merge: MergeRules;
  /** What could not be read, e.g. "branch rules need admin access on acme/storefront". */
  notes: string[];
  /** Absent for a checkout without a GitHub remote. */
  repo?: GitRepo;
};

/** The one-call project outcome, returned as-is by project_get. */
export type ProjectOutcome = {
  asOf: Timestamp;
  /** Absent until lead_start. */
  lead?: Lead;
  /** Hint for the next call. */
  next?: string;
  /** The profiles its agents may run on (`project_set`), the hub's default first; absent from older hubs. */
  profiles?: ProfileName[];
  project: ProjectSummary;
  stale: boolean;
  /** Absent until the project has a task. */
  taskCounts?: TaskCounts;
  /** Newest first. */
  tasks?: Task[];
  /** Newest activity first. Task threads are left out; they show under `tasks`. */
  threads: ThreadSummary[];
  /** The merge trains of the project's repos; absent until one of its PRs was enqueued. */
  trains?: TrainState[];
  /** True when `threads`, `workstreams` or `tasks` was trimmed to its limit. */
  truncated?: boolean;
  /** Open workstreams (not done, stopped or failed), newest first. */
  workstreams?: Workstream[];
};

/** Why something could not be done, and the one step that fixes it. */
export type ProjectProblem = {
  code: ProjectProblemCode;
  fix?: string;
  message: string;
};

export type ProjectProblemCode =
  | "other"
  | "machine_offline"
  | "no_worker"
  | "gh_unavailable"
  | "gh_no_access"
  | "path_missing"
  | "not_a_git_repo"
  | "dest_exists"
  | "clone_failed"
  | "node_too_old";

export type ProjectPurchasesInput = {
  machineId: MachineId;
  projectId: ProjectId;
};

export type ProjectPurchasesOutput = {
  /** Absent until the person picks one: the project can't pay until then. */
  card?: PaymentCard;
  next?: string;
  /** Newest first, at most 200. */
  purchases: PurchaseLogEntry[];
  truncated?: boolean;
};

/**
 * A project: a workspace with a lead and its own directory, on its home machine, where the lead runs. Its
 * `projectId` is the node's id for that directory, so the ref also addresses the files; the directory may be a git
 * repo or a plain folder. A project holds zero or more repos (`ProjectRepo`), each in a node directory of its
 * own or in the project's.
 */
export type ProjectRef = {
  machineId: MachineId;
  projectId: ProjectId;
};

export type ProjectRemoveInput = {
  machineId: MachineId;
  projectId: ProjectId;
  /**
   * Also delete its folder, with everything in it: refused for a home folder, fleetd's own, or one holding another
   * project. Absent: the folder stays.
   */
  removeFolder?: boolean;
  /**
   * Also force-remove the fleetd worktrees its agents worked in, uncommitted changes and all, once its agents have
   * stopped. Their branches and the checkout stay as they are.
   */
  removeWorktrees?: boolean;
};

export type ProjectRemoveOutput = {
  next?: string;
  ok: true;
  truncated?: boolean;
};

export type ProjectRepo = {
  /** The branch its work lands on; absent until fleetd knows it. */
  base?: string;
  /**
   * The node's directory holding its files: the project's own `ProjectRef` when the project's directory is this
   * repo.
   */
  checkout: ProjectRef;
  name: RepoName;
  /** The checkout's directory on its machine; absent before its node reported it. */
  path?: string;
  repoId: RepoId;
  /** Its origin remote, shortened; absent for a repo with no remote, or before fleetd has read it. */
  repoKey?: RepoKey;
};

export type ProjectRepoAddInput = {
  /** With `url`: a separate copy, cloned into the first free folder next to the destination (`<dest>-2`, `-3`…) when it is taken. */
  copy?: boolean;
  /** With `url`: clone here instead of `<cloneRoot>/<name>`. */
  dest?: string;
  machineId: MachineId;
  /** Absent: from its remote or folder, e.g. `api`, made unique in the project. */
  name?: RepoName;
  /** A git checkout on the project's machine. */
  path?: string;
  projectId: ProjectId;
  /** A GitHub URL, `git@github.com:o/r.git`, or `owner/repo`, cloned onto the project's machine. */
  url?: string;
  /**
   * With `url`: when the destination is already a checkout of the same repository that no bot uses, add it instead of
   * failing. A bot's folder is never shared with another bot: the repo is cloned into a free folder next to it instead.
   */
  useExisting?: boolean;
};

export type ProjectRepoAddOutput = {
  /** A clone was started: its `project.clone_progress`, `project.added` and `project.add_failed` events carry it. */
  addId?: string;
  /** From an older hub only: the project the checkout was until then, archived read-only. A hub of now never archives one. */
  archived?: ProjectRef;
  next?: string;
  /** The checkout's directory (the clone's destination for a url). */
  path: string;
  /** The repo, once added; absent while a clone runs. */
  repo?: ProjectRepo;
  /** A separate copy: the folder it is cloned beside, another bot's or taken by something else. */
  separateFrom?: string;
  truncated?: boolean;
};

export type ProjectRepoListInput = {
  machineId: MachineId;
  projectId: ProjectId;
};

export type ProjectRepoListOutput = {
  next?: string;
  /** Oldest first, its own repo first; none for a plain folder. */
  repos: ProjectRepo[];
  truncated?: boolean;
};

export type ProjectRepoRemoveInput = {
  machineId: MachineId;
  name: RepoName;
  projectId: ProjectId;
};

export type ProjectRepoRemoveOutput = {
  /** The repo's live tasks, cancelled. */
  cancelled: TaskId[];
  next?: string;
  removed: ProjectRepo;
  truncated?: boolean;
};

/** Who merges a bot's PRs: people (on GitHub; the default for a new bot), or fleetd's merge train. */
export type Merger = "people" | "fleetd";

/**
 * How the train merges a bot's PRs: test_first, "Test, then merge" (batches whose combined tree passed CI; the
 * default), or verify_after, "Merge, then verify" (each PR on its own green CI, side by side, and a red base afterwards
 * bisected and its culprit reverted).
 */
export type MergeMode = "test_first" | "verify_after";

/**
 * How deeply the train reviews a bot's PRs: standard, one reviewer on every PR; auto, the default for a new bot, which
 * adds a panel (a breaker and a second opinion, on another provider's model where the workspace has one) to the PRs the train finds risky; or
 * thorough, the panel on every PR. Every level keeps the one reviewer's full power.
 */
export type ReviewLevel = "standard" | "auto" | "thorough";

/** Which model gives a bot's panel its second opinion, from the hub, which the train and every app go by. */
export type SecondOpinion = {
  /** Its Fast speed. */
  fast?: true;
  /** What it means, in one short plain sentence, to show under the picker. */
  line: string;
  /** The model it runs on; absent: no model can give one, so the panel runs without it, and from older hubs. */
  model?: ModelName;
  /** The model's short name: "Gemini 4 Neon". */
  modelName?: string;
  /** A person picked it (`project_settings_set` reviewSecondOpinionModel); false: fleetd picked it. */
  picked: boolean;
  /** For apps from before Settings › AI: the profile it runs on, when one has its model and level. */
  profile?: ProfileName;
  /** Its reasoning level. */
  reasoning?: Effort;
  /** Its Ultrafast speed. */
  ultrafast?: true;
};

/** A person's pick of a second opinion's model. */
export type SecondOpinionPick = {
  fast?: true;
  model: ModelName;
  reasoning: Effort;
  ultrafast?: true;
};

/**
 * How a bot's PRs merge while other bots share one of its GitHub repos: one merge train per repo, so one mode, which
 * a change in any of them changes for all.
 */
export type MergeShared = {
  /** The other bots' titles. */
  bots: string[];
  /** The mode that repo's train merges by. */
  mode: MergeMode;
};

/**
 * A base of one of a bot's repos that requires branches to be up to date before merging, so its PRs land one at a time
 * in "Merge, then verify" however many run side by side.
 */
export type UpToDateRule = {
  base: string;
  /** Whether this hub's GitHub access may turn it off (`project_settings_set` upToDateOff): it administers the repo,
   * and the rule is the repo's own, not an organization's. */
  canTurnOff: boolean;
  /** What it means and the fix, in one line. */
  line: string;
  repo: GitHubRepo;
};

/**
 * A bot's risk rules where people merge its PRs: the train merges a PR itself when every file matches a rule of
 * `itself`, and never when any file matches one of `person`. A rule is a path glob (`docs/**`, `*.sql`; one with no `/`
 * matches a file's name in any folder) or a named kind: docs, tests, lockfile-bumps or formatting for `itself`, auth,
 * billing, migrations, infra, ci or secrets for `person`.
 */
export type RiskRules = {
  itself: string[];
  person: string[];
};

/** What a project is doing, in one word. */
export type KnownProjectRowState = "working" | "waiting_on_you" | "blocked" | "idle";
/** KnownProjectRowState, or a value from a newer hub. */
export type ProjectRowState = KnownProjectRowState | (string & {});

export type ProjectSetInput = {
  /**
   * Its cheap-helpers switch, off by default: its writers may hand looking to helpers on Haiku (`start_helper`), and
   * its routine jobs (rebases, conflict fixes, repeat reviews, PR text) start on Sonnet and move up to its Agents pick
   * on a failure. It turns on only while Sonnet 5.5 and Haiku 5.5 are switched on in Settings › AI. An owner's or
   * admin's key only; absent: unchanged.
   */
  cheapHelpers?: boolean;
  /** Drop its lead's own profile: its lead switches back to the hub's lead profile at its next idle moment. */
  leadDefault?: boolean;
  /** The profile its lead runs on, switching at its next idle moment, any of the hub's; absent: unchanged. */
  leadProfile?: ProfileName;
  /** Start its lead again on its lead profile now, keeping its chat, memory and orders; a turn under way is stopped first. */
  leadRestart?: boolean;
  machineId: MachineId;
  /** How the train merges its PRs from now on. A person's key only. */
  mergeMode?: MergeMode;
  /** Who merges its PRs from now on: people (the train never merges one) or fleetd's merge train. A person's
   * key only. */
  merges?: Merger;
  /** Which profiles its agents may run on besides the default; absent: unchanged. */
  profiles?: ProfileName[];
  projectId: ProjectId;
};

export type ProjectSetOutput = {
  /** Its lead's own profile; absent: none, so its lead starts on the hub's lead profile. */
  leadProfile?: ProfileName;
  next?: string;
  /** The profiles it allows now, the default first. */
  profiles: ProfileName[];
  truncated?: boolean;
};

export type ProjectSettings = {
  /** How the changes of each of its repos land. Absent from older hubs. */
  landing?: RepoLanding[];
  ownMachinesOnly?: boolean;
  /** Its agents' variables, by name. A secret's value is never here. */
  env: ProjectEnvVar[];
  /**
   * `setup`'s computer image, from the node, now: absent while it is offline or too old to say, and from older hubs.
   */
  image?: ComputerImage;
  machineId: MachineId;
  /** Its risk rules, used while people merge its PRs; the defaults until a person edits them. Absent from older
   * hubs. */
  mergeRules?: RiskRules;
  /**
   * Its own "Which profile for what", which its lead reads instead of the workspace's (`ProfilesListOutput.guide`);
   * absent: it follows the workspace's.
   */
  profileGuide?: string;
  projectId: ProjectId;
  /** The bases of its repos that require branches up to date, read while it merges, then verifies; absent: none. */
  upToDate?: UpToDateRule[];
  /** Other bots share one of its GitHub repos, so its merge mode; absent: none does, and from older hubs. */
  mergeShared?: MergeShared;
  /** The repo `setup` is for; absent when it is the project's own directory's, and from older hubs. */
  repo?: RepoName;
  /** Its panel's second opinion. Absent from older hubs. */
  secondOpinion?: SecondOpinion;
  /** For apps from before Settings › AI: the profiles a person may pick for the second opinion. */
  secondOpinionChoices?: ProfileName[];
  /** The models a person may pick for the second opinion, another company's first, strongest first. Absent from older
   * hubs. */
  secondOpinionModels?: AiModel[];
  /** What runs in each new worktree before its agent starts; no commands when none are set. */
  setup: WorktreeSetup;
  /**
   * Whether the workspace keeps browser sign-ins of the bot now (or its machine a browser profile from before, waiting
   * to be imported), so Forget browser sign-ins has something to forget. Absent from an older workspace.
   */
  signinsKept?: boolean;
  title: string;
  workspaceRoot: string;
  /** From the node, now: absent while it is offline or too old to say. */
  worktrees?: ProjectWorktrees;
  /** Why `worktrees` is absent. */
  worktreesUnknown?: string;
};

export type ProjectSettingsGetInput = {
  /**
   * false: answered from the workspace alone, without asking the bot's machine, so at once: no `worktrees`,
   * `worktreesUnknown` or `image`, and `signinsKept` counts only the workspace's sign-ins. Absent or true: the machine is
   * asked too. A workspace without the `settings_quick` feature asks it anyway.
   */
  machine?: boolean;
  machineId: MachineId;
  projectId: ProjectId;
  /** The repo whose own setup to read; absent, or the project's own directory: the project's. */
  repo?: RepoName;
};

export type ProjectSettingsGetOutput = {
  next?: string;
  /**
   * The caller may read these settings but not change them (`project_settings_set` would refuse it), so the apps show
   * them with their controls off. Absent: it may, and from older hubs.
   */
  readOnly?: boolean;
  settings: ProjectSettings;
  truncated?: boolean;
};

export type ProjectSettingsSetInput = {
  /**
   * How this repo's changes land from now on, for every bot with it; those under way end as they began. The key of an
   * owner or admin only.
   */
  landing?: { how: Landing; repo: GitRepo };
  /** Its bot's color, from the palette; grey is the default. */
  avatarColor?: BotColor;
  /** Its bot's body, from the shapes; pebble is the default. */
  avatarShape?: BotShape;
  /**
   * Turns on or off whether a GitHub issue labelled `fleetd` in its repos opens an order (on by default). A person's
   * alone.
   */
  issueOrders?: boolean;
  /** Turns on or off whether its changes are checked on screens before they merge (off by default). A person's alone. */
  proofByUse?: boolean;
  simpleMode?: boolean;
  ownMachinesOnly?: boolean;
  machineId: MachineId;
  /** How the train merges its PRs from now on. A person's key only. */
  mergeMode?: MergeMode;
  /** Replaces its risk rules (a person's key only); the defaults are kept as none. */
  mergeRules?: RiskRules;
  /** Who merges its PRs from now on: people (the train never merges one) or fleetd's merge train. A person's
   * key only. */
  merges?: Merger;
  /** Its own "Which profile for what" from its lead's next fresh start; "" drops it, so it follows the workspace's. */
  profileGuide?: string;
  projectId: ProjectId;
  /**
   * The repo whose own setup to set, no commands turning it off; absent, or the project's own directory: the
   * project's. Title is the project's either way.
   */
  repo?: RepoName;
  /** How deeply the train reviews its PRs from now on. A person sets any level; a lead only a deeper one. */
  review?: ReviewLevel;
  /** For apps from before Settings › AI: the profile whose model and level its second opinion runs on from now on. */
  reviewSecondOpinion?: ProfileName;
  /** The model its panel's second opinion runs on from now on: one of `secondOpinionModels`, at a level it takes. A
   * person's key only. */
  reviewSecondOpinionModel?: SecondOpinionPick;
  /** Drop the person's pick: fleetd picks the second opinion again. A person's key only. */
  reviewSecondOpinionAuto?: boolean;
  /** Replaces the setup; no commands turns it off. */
  setup?: WorktreeSetup;
  /** The project's name in fleetd; its folder keeps its own. */
  title?: string;
  /**
   * Turns off "require branches to be up to date" on this repo's default branch, and nothing else of its rules (an
   * admin's key only, one of `upToDate` that can turn off).
   */
  upToDateOff?: GitHubRepo;
};

export type ProjectSettingsSetOutput = {
  next?: string;
  settings: ProjectSettings;
  truncated?: boolean;
};

export type ProjectSigninsForgetInput = {
  machineId: MachineId;
  projectId: ProjectId;
};

export type ProjectSigninsForgetOutput = {
  next?: string;
  ok: true;
  truncated?: boolean;
};

/** A site a project fetches and opens without asking: a person approved its first visit. */
export type ProjectSite = {
  allowedAt: Timestamp;
  /** Who approved it: `human:<their device's name>`. */
  allowedBy: string;
  /** Its host, without a leading `www.`: `example.com`. Its subdomains are sites of their own. */
  site: string;
};

export type ProjectSiteRevokeInput = {
  machineId: MachineId;
  projectId: ProjectId;
  site: string;
};

export type ProjectSiteRevokeOutput = {
  next?: string;
  /** What it may still fetch and open unasked. */
  sites: ProjectSite[];
  truncated?: boolean;
};

export type ProjectSitesInput = {
  machineId: MachineId;
  projectId: ProjectId;
};

export type ProjectSitesOutput = {
  next?: string;
  /** By site. */
  sites: ProjectSite[];
  truncated?: boolean;
};

/** One project on the Status screen: a state word, its work in groups, agents running and the last merge. */
export type ProjectStatusRow = {
  /** Its task agents holding a slot now (the lead's own turn is not one). */
  agentsRunning: number;
  asOf: Timestamp;
  /**
   * Blocked only: the one action that fixes it, when a person can. Absent on older hubs and where nothing a person does
   * fixes it.
   */
  blockedFix?: BlockedFix;
  /** Blocked only: why, in one line, for the expanded row. */
  blockedReason?: string;
  counts: StatusCounts;
  /** Group by group in `StatusGroup` order, newest first in each, at most `STATUS_ITEMS_PER_GROUP` per group. */
  items: StatusItem[];
  lastMerged?: LastMerged;
  /**
   * Its lead runs on fleetd's computers while its machine is away (fleetd cloud's lead failover), until it moves back:
   * what its machine does (offline, degraded, its usage paused) blocks nothing, and the apps don't say it does.
   */
  leadMoved?: true;
  /**
   * Landed changes on its repos over the last 7 calendar days in the hub's zone, today included, by every route
   * (metrics_get's count). Absent when the metrics know none of its repos, so nothing is read as zero.
   */
  merged7d?: number;
  projectRef: ProjectRef;
  /** Set when a source the row reads (its machine, its repos on GitHub, their merge train) went quiet. */
  stale?: StaleMark;
  state: ProjectRowState;
  /** Of `merged_7d`, the share the merge train landed, in percent. Absent when nothing landed. */
  throughFleetdPct7d?: number;
  title: string;
  /** Blocked by a usage pause on this machine's login: the app offers Resume (usage_resume) for it. */
  usagePausedOn?: MachineId;
  /**
   * With `usage_paused_on`: the pause in its own words ("paused until Sun 23:40 UTC (usage limit on devbox's
   * login)"), which `blocked_reason` may not be when the machine is also degraded.
   */
  usagePausedReason?: string;
  /**
   * Worth knowing, but it stops nothing: a check red on main, and whether a fix is under way ("`ios sessions` is
   * red on main, fix in progress"). Any state.
   */
  warning?: string;
};

export type ProjectStopInput = {
  projectRef: ProjectRef;
  reason?: string;
};

export type ProjectStopOutput = {
  /** Tasks this call cancelled. */
  cancelled: number;
  /** Optional legacy stop message (absent on hubs that emit `chat.activity` instead). */
  message?: ChatMessage;
  next?: string;
  /** Orders this call stopped. */
  stopped: number;
  /** Plain-language summary of what stopped. */
  summary?: string;
  truncated?: boolean;
};

export type ProjectSetupUndoInput = {
  /** The chat line that said what the lead changed. */
  messageId: ChatMessageId;
  projectRef: ProjectRef;
};

export type ProjectSetupUndoOutput = {
  next?: string;
  ok: true;
};

export type ProjectSummary = {
  /**
   * When it was archived. An archived project keeps its chat, memory and folder, and its lead doesn't start until
   * it is brought back (`project_archive` with `archived: false`).
   */
  archivedAt?: Timestamp;
  /** The person who archived it. Absent: its lead did, or it was archived before the workspace kept who. */
  archivedBy?: PersonRef;
  /**
   * Its picture's id, from the hub, once a person gave it one (`project_avatar_set`): it changes with each new
   * picture, whose bytes come from `project_avatar_get`. Absent: its letters show.
   */
  avatar?: string;
  /** Its bot's color, from the hub, the one a person picked (`project_settings_set`). Absent: grey, the default. */
  avatarColor?: BotColor;
  /** Its bot's body, from the hub, the one a person picked or a new bot got from its id (`project_settings_set`).
   * Absent: pebble, the default. */
  avatarShape?: BotShape;
  /**
   * Whether a GitHub issue labelled `fleetd` in its repos opens an order (on unless a person turned it off), from the
   * hub. Absent for a bot with no repo on GitHub, and from an older hub.
   */
  issueOrders?: boolean;
  /**
   * Whether its changes are checked on screens before they merge (off unless a person turned it on), from the hub: its
   * leads write user steps into briefs only while it is on. Absent from an older hub.
   */
  proofByUse?: boolean;
  simpleMode?: boolean;
  /**
   * The key that created it, from the hub. Absent for a project the hub didn't make, and for a project made before it
   * was recorded.
   */
  createdBy?: ProjectCreator;
  /**
   * Its built-in icon, from the hub, which its chat shows when it has no picture: the one a person picked
   * (`project_icon_set`), else one the hub derives from its id, the same on every app and every launch. Absent from
   * a node and an older hub: its letters show.
   */
  icon?: ProjectIcon;
  lastActivityAt: Timestamp;
  machineId: MachineId;
  /** How the train merges its PRs, from the hub. Absent: "Test, then merge", from an older hub too. */
  mergeMode?: MergeMode;
  /**
   * Who merges its PRs, from the hub: people, the default for a new bot (the train reviews them and keeps them
   * up to date, never merges one), or fleetd's merge train. Absent from an older hub: fleetd.
   */
  merges?: Merger;
  projectId: ProjectId;
  /** The git repos it holds, from the hub; none for a plain directory, from a node, and from an older hub. */
  repos?: ProjectRepo[];
  /** How deeply the train reviews its PRs, from the hub. Absent from a node and an older hub: standard. */
  review?: ReviewLevel;
  threads: ThreadCounts;
  title: string;
  workspaceRoot: string;
};

/** One fleetd worktree of the project on its node, under `<node home>/worktrees/<project>/`. */
export type ProjectWorktree = {
  /** A writer's branch; absent for a read or review task's detached worktree. */
  branch?: string;
  path: string;
  /** The session that works in it. */
  sessionId: ThreadId;
  /** It has changes git hasn't committed (gitignored files don't count): deleting the project loses them. */
  uncommitted: boolean;
};

/** Where the project's worktrees live on its node and what is there now. */
export type ProjectWorktrees = {
  /**
   * The branch new worktrees start from, freshly fetched from the remote: the repo's default branch. Absent for a
   * repo with no commit yet.
   */
  baseBranch?: string;
  /** `<node home>/worktrees/<project>`: every new worktree of the project goes here, one per session. */
  dir: string;
  /**
   * Whether the node still keeps a browser profile of the project's sign-ins from before they were kept in the
   * workspace (D221), not imported yet. The workspace folds it into `ProjectSettings.signinsKept`.
   */
  signinsKept?: boolean;
  worktrees: ProjectWorktree[];
};

/** `prompt.changed`. */
export type PromptChangedData = {
  id: string;
  projectRef?: ProjectRef;
  /** Absent on a reset. */
  ref?: string;
  scope: PromptScope;
  /** The warnings' codes. */
  warnings?: string[];
};

/** `prompt_get`: every level of one prompt for the asked project (or hub-wide). */
export type PromptDetail = {
  default: PromptVersion;
  effective: PromptVersion;
  global?: PromptOverride;
  group: PromptGroup;
  id: PromptId;
  kind: PromptKind;
  /** False for a one-shot: it has the hub-wide level only. */
  perProject: boolean;
  placeholders: Placeholder[];
  project?: PromptOverride;
  /** The default's rules, with `present` for `effective`. */
  safetyRules: SafetyRule[];
  /** The scope of `effective`. */
  scope: PromptScope;
  sentWhen: string;
  stale?: StalePrompt;
  title: string;
  warnings: PromptWarning[];
};

export type PromptGetInput = {
  /** Absent: list every prompt. */
  id?: PromptId;
  /** The texts in effect for this project; absent: hub-wide. */
  projectRef?: ProjectRef;
};

export type PromptGetOutput = {
  next?: string;
  /** Without an id: your edits to prompts a release retired, hub-wide ones and the asked project's. */
  orphans?: RetiredPromptOverride[];
  /** With an id: that prompt. */
  prompt?: PromptDetail;
  /** Without an id: every prompt. */
  prompts?: PromptSummary[];
  truncated?: boolean;
};

/** Where the app lists it. */
export type PromptGroup = "lead" | "tasks" | "reviews_and_checks" | "messages" | "one_shots";

/** Prompt registry id, dotted lowercase words */
export type PromptId = string;

/** How the text reaches the model. */
export type PromptKind = "start" | "msg" | "oneshot";

/** A human's override: its text and the default it was edited from (absent for a hand-made file). */
export type PromptOverride = {
  base?: PromptRef;
  ref: PromptRef;
  text: string;
};

/** <prompt id>@<10 lowercase hex of the text's git blob SHA> */
export type PromptRef = string;

/** Which text is meant: the one shipped in the binary, the hub-wide override, or one project's override. */
export type PromptScope = "default" | "global" | "project";

export type PromptSetInput = {
  /** The default ref the text was edited from (`prompt_get` default.ref); absent: the one shipped now. */
  base?: PromptRef;
  /** Return the warnings without saving; with reset, the ref that would be in effect, without resetting. */
  dryRun?: boolean;
  id: PromptId;
  /** Required with scope project. */
  projectRef?: ProjectRef;
  /**
   * True deletes your text at this scope (or your edit to a prompt fleetd retired), so the next level applies.
   * Only an explicit reset does that: a missing text is an error, never a reset.
   */
  reset?: boolean;
  scope: PromptScope;
  /** The text to save. Required unless `reset` is true. */
  text?: string;
};

export type PromptSetOutput = {
  next?: string;
  ref: PromptRef;
  truncated?: boolean;
  /** What the edit may break; it is saved anyway. */
  warnings: PromptWarning[];
};

/** A row of `prompt_get`'s list. */
export type PromptSummary = {
  defaultRef: PromptRef;
  group: PromptGroup;
  id: PromptId;
  kind: PromptKind;
  /** The override in effect, when `scope` is not `default`. */
  overrideRef?: PromptRef;
  /** Which text is in effect for the asked project (or hub-wide). */
  scope: PromptScope;
  sentWhen: string;
  stale: boolean;
  title: string;
};

/** One exact text. */
export type PromptVersion = {
  ref: PromptRef;
  text: string;
};

/** What an edit may break. Never a refusal: the text is saved anyway. */
export type PromptWarning = {
  code: PromptWarningCode;
  enforced?: Enforcement;
  message: string;
  /** `placeholder_*`: its name. */
  placeholder?: string;
  /** `safety_rule_missing`: the rule's id and who still enforces it. */
  rule?: string;
};

export type PromptWarningCode = "placeholder_missing" | "placeholder_unknown" | "safety_rule_missing" | "too_long";

/** A purchase as its request keeps it: what the person approves. */
export type Purchase = {
  /** The project's card when it asked. */
  card: PaymentCard;
  /** When its card was filled into the checkout; absent until then. A purchase fills once. */
  filledAt?: Timestamp;
  items: PurchaseItem[];
  /** The browser session that asked, the one its fill is for. */
  sessionId: BrowserSessionId;
  shop: PurchaseShop;
  total: PurchaseTotal;
};

/** One thing in the basket. */
export type PurchaseItem = {
  /** Its price in the total's currency, when the checkout shows one. */
  amount?: Amount;
  /** What it is, as the checkout names it: `Double room, 12-14 Nov, 2 nights`. */
  name: string;
  /** How many; absent: 1. */
  quantity?: number;
};

/** One purchase in a project's log: what it was, and what the person and the node did with it. */
export type PurchaseLogEntry = {
  answeredAt?: Timestamp;
  /** Who approved or denied it: `human:<device>`. */
  answeredBy?: string;
  askedAt: Timestamp;
  /** What happened last, in one line. */
  note?: string;
  purchase: Purchase;
  requestId: ChatRequestId;
  state: RequestState;
};

/** The shop the lead buys from. */
export type PurchaseShop = {
  /**
   * The checkout page's host: `shop.example.com`. The card fills only on it (and its subdomains) and in its
   * payment provider's frames.
   */
  domain: ShopDomain;
  /** Its name, as the shop calls itself: `Hotel Adlon`. */
  name: string;
};

/** The total the checkout shows, with everything in it (taxes, fees, shipping). */
export type PurchaseTotal = {
  amount: Amount;
  currency: Currency;
};

/** What only this phone knows of its chats, for its icon's number (the apps' chatUnseen.ts). */
export type PushChats = {
  /** Muted on this phone: only a card still open counts there. */
  muted: ProjectRef[];
  /** Marked unread by hand on this phone: counts until it is opened. */
  unread: ProjectRef[];
};

export type PushBadgeInput = {
  /**
   * Counts the chats with a message not seen or a card still open, each once, and keeps this for the phones registered
   * with the caller's key. Absent (an older app): each open request, and each chat waiting on a reply.
   */
  chats?: PushChats;
};

export type PushBadgeOutput = {
  badge: number;
  next?: string;
  truncated?: boolean;
};

/** A phone that gets its person's notifications. Its token and key stay on the hub. */
export type PushDevice = {
  createdAt: Timestamp;
  deviceId: PushDeviceId;
  /** The last notification the relay took for it. */
  lastSentAt?: Timestamp;
  name: string;
  /** Its notification switches as kept, every one given (a hub from before them leaves this out). */
  notify?: PushNotify;
  platform: PushPlatform;
};

export type PushDeviceId = string;

export type PushDeviceRegisterInput = {
  /** Has the number on its icon counted as push_badge counts it with `chats`. Absent: as for an older app. */
  chats?: PushChats;
  name: string;
  /** Its notification switches; absent keeps the ones it had. */
  notify?: PushNotify;
  platform: PushPlatform;
  /** The device's X25519 public key: 32 bytes, standard base64. */
  publicKey: string;
  /** The APNs device token (hex) or the FCM registration token. */
  token: string;
};

export type PushDeviceRegisterOutput = {
  device: PushDevice;
  next?: string;
  /**
   * The hub sends phone notifications: through its relay, push.fleetd.sh unless one is set. False when an admin
   * turned them off.
   */
  relay: boolean;
  truncated?: boolean;
};

export type PushDeviceRemoveInput = {
  deviceId: PushDeviceId;
};

export type PushDeviceRemoveOutput = {
  device: PushDevice;
  next?: string;
  truncated?: boolean;
};

export type PushDevicesListInput = { [key: string]: unknown };

export type PushDevicesListOutput = {
  devices: PushDevice[];
  next?: string;
  relay: boolean;
  truncated?: boolean;
};

/**
 * A phone's own notification switches, each on when absent: needsMe (a question, an approval, anything else waiting on
 * you), finished (a bot finished what you asked: an order landed or stopped), machineOffline (a machine went offline or
 * hit a limit).
 */
export type PushNotify = {
  finished?: boolean;
  machineOffline?: boolean;
  needsMe?: boolean;
};

export type PushPlatform = "ios" | "android";

export type PushRelaySetInput = {
  /**
   * The relay's key (its FLEETD_PUSH_RELAY_KEY_FILE), sealed to this hub's boxPubKey (hub_info); the hub sends
   * it as a bearer token. Absent: the relay takes no key.
   */
  key?: SealedSecret;
  url: string;
};

export type PushRelaySetOutput = {
  /** The hub uses the default relay, https://push.fleetd.sh. */
  default: boolean;
  /** The hub keeps a key for the relay. */
  key: boolean;
  next?: string;
  truncated?: boolean;
  /** Absent: no relay, no notifications. */
  url?: string;
};

export type QuietWindow = {
  from: Timestamp;
  to: Timestamp;
};

/** A commit that reached the base outside the train, as `work_list` shows it: what the hub's `Landings` reads back. */
export type RecentLanding = {
  /** The commit's committer time. */
  at: Timestamp;
  authorEmail?: string;
  /** The work it matched exactly: "P5", "T12", "C7". */
  covers: string[];
  /** The PR it merged as, when its message or the host names one: "#57", or its URL. */
  pr?: string;
  route: LandingRoute;
  sha: CommitSha;
  subject: string;
};

/** The files of a recording, each scrubbed on the node before upload. */
export type RecordingFile = "actions" | "dom" | "video" | "video_mp4";

/** How a recovering task goes on. */
export type RecoveryMode = "resume" | "compact" | "fresh";

/** `machine.recovery_paused`. */
export type RecoveryPausedData = {
  /** true: dead agents there wait instead of resuming; false: they resume again. */
  paused: boolean;
  /** The agents whose deaths opened it, oldest first. */
  taskIds?: TaskId[];
  /** When it closes if nothing else dies there; an agent there completing closes it sooner. */
  until?: Timestamp;
};

/** What a `remember` or `forget` call wrote, as a line in the project's chat. Undone with `memory_undo`. */
export type RememberedItem = {
  /**
   * A bot's line: who taught it, the person the lead's turn was for or whose edit wrote it. Absent: the lead's own,
   * a line in user scope, or one from an older workspace.
   */
  by?: PersonRef;
  /** `forget` removed `text`; Undo puts it back. */
  forgotten?: boolean;
  /**
   * A bot's change held for an admin's OK, as it loosens what asks or merges: waiting (nothing written yet), kept by an
   * admin (written), or dropped. Absent: written at once.
   */
  hold?: MemoryHold;
  /** User scope: whose memory it is in. Absent for the shared `user.md` of a hub from before people. */
  person?: PersonId;
  /** Why it was forgotten. */
  reason?: string;
  /** The whole entry it replaced, which Undo puts back. */
  replaced?: string;
  scope: MemoryScope;
  /** The entry written; with `forgotten`, the whole entry removed. */
  text: string;
  topic?: MemoryTopic;
  undone?: boolean;
};

export type RemoteRepo = string;

export type RepeatStat = {
  label: string;
  /** Runs in a row with no edit between them. */
  n: number;
  taskId?: TaskId;
  threadId: ThreadId;
  totalMs: number;
};

/** `repo.advanced`: a node's fetch saw the remote's default branch move, so the hub reads the repo's merges now. */
export type RepoAdvancedData = {
  branch: string;
  /** Absent on the first fetch the node saw. */
  from?: CommitSha;
  repo: RemoteRepo;
  to: CommitSha;
};

/** What a repo's figures were read from. */
export type RepoCoverage = {
  defaultBranch?: string;
  host: GitHost;
  /** Merges are known from here on (the first read backfills 90 days). */
  knownSince?: Timestamp;
  /** The last good read of its host's API or its git log. */
  lastRead?: Timestamp;
  /**
   * The host's merged PRs are still being read back to the backfill's start: a busy repo's first read is bounded,
   * and the next reads go on from where it stopped. `known_since` is as far as they have reached.
   */
  partlyRead?: boolean;
  repo: RemoteRepo;
  /**
   * What can't be known of this repo's changes from what it is read from, one plain line each: on a repo read
   * from git alone, who merged, reviews and bots. Absent when its host is read through its API.
   */
  unknown?: string[];
};

export type RepoId = string;

export type RepoKey = string;

/** Repo name, [a-z0-9-]{1,32} */
export type RepoName = string;

/** A repo whose reads are failing: its figures stop at `since`, never a silent zero. */
export type RepoStale = {
  /** "GitHub not read since 14:02: `gh` is signed out". */
  reason: string;
  repo: RemoteRepo;
  since: Timestamp;
};

/** `request.opened`, `request.updated`. */
export type RequestEventData = {
  /** Who answered it ("human:<device>"), once someone did. */
  by?: string;
  kind: RequestKind;
  requestId: ChatRequestId;
  state: RequestState;
  /** The order it is about, when it is about one. */
  workstreamId?: WorkstreamId;
};

/**
 * What a lead needs a person for that chat can't carry safely: a secret value (entered in a masked field and sealed to
 * the sink's node, never in a transcript), or an approval of a risky command (a gated run, or a session's tool
 * prompt). The lead asks everything else in chat.
 */
export type RequestKind = "secret" | "approval";

/**
 * The state names of the chat items that show it (`SecretRequestState`, `CommandApprovalState`). secret: open →
 * stored | withdrawn. approval: open → approved → ran | failed, or open → denied; an approval the node could not run
 * goes back to open with the reason in `evidence`.
 */
export type RequestState = "open" | "stored" | "withdrawn" | "approved" | "denied" | "ran" | "failed";

/** A person's own answer to the apps' question about masked replays. Absent: not answered. */
export type ReplayAnswer = {
  answer?: "no" | "yes";
  next?: string;
  truncated?: boolean;
};

export type ReplayAnswerGetInput = Record<string, never>;

export type ReplayAnswerSetInput = {
  answer: "no" | "yes";
};

/** Where an order's `requested_at` came from. */
export type RequestedBasis = "source" | "chat" | "opened";

export type RequestsListInput = {
  limit?: number;
  projectRef?: ProjectRef;
  /** Absent: every state. */
  state?: RequestState;
};

export type RequestsListOutput = {
  next?: string;
  requests: HumanRequest[];
  truncated?: boolean;
};

/**
 * An override of a prompt a release retired (merged into another, or replaced by fixed text), kept so the human can
 * carry what they wrote into a prompt that still exists. Its file stays until `prompt_set` with `reset: true` on its id.
 */
export type RetiredPromptOverride = {
  /** The retired id. */
  id: PromptId;
  projectRef?: ProjectRef;
  /** `global` or `project`. */
  scope: PromptScope;
  /** The prompt that now covers what this one said, when one does. fleetd never copies the text over itself. */
  suggestedTarget?: PromptId;
  text: string;
  title: string;
  /** What replaced it, in one line. */
  why: string;
};

/** Its reviews, rolled up. */
export type KnownReviewState = "approved" | "changes_requested" | "none" | "pending";
/** KnownReviewState, or a value from a newer hub. */
export type ReviewState = KnownReviewState | (string & {});

export type ReviewSummary = {
  /** Open blocking findings on this change; absent when none. */
  blocking?: number;
  /** Reviewers who reported in this round, including requests for changes. */
  done: number;
  github?: "approved" | "changes_requested" | "pending" | "dismissed";
  /** Assigned reviewers in this round. Zero when no roster is known. */
  needed: number;
  /** People's reviews on GitHub holding it (each review requesting changes, each unresolved thread they started); absent when none. */
  people?: number;
  state: ReviewState;
};

export type KnownReviewVerdictKind = "approved" | "changes_requested" | "commented" | "dismissed";
/** KnownReviewVerdictKind, or a value from a newer hub. */
export type ReviewVerdictKind = KnownReviewVerdictKind | (string & {});

/**
 * Where the team's Tailscale gateway is: `off` (none), `starting` (the hub is starting it), `login` (waiting for a sign-in at
 * `loginUrl`), `approve` (signed in; a tailnet admin approves the device), `connected`, or `failed` (`problem` says why).
 */
export type KnownTailnetStatus = "off" | "starting" | "login" | "approve" | "connected" | "failed";
/** KnownTailnetStatus, or a value from a newer hub. */
export type TailnetStatus = KnownTailnetStatus | (string & {});

/**
 * The team's Tailscale connection. fleetd's cloud: one gateway device it runs, through which its computers reach the
 * tailnet. A self-hosted hub: its own computer's Tailscale, through which machines not on the tailnet reach tailnet MCP
 * servers (`off` until Connect; `failed` when Tailscale isn't running there).
 */
export type TailnetState = {
  /** `connected`: the gateway's name on the tailnet. */
  device?: string;
  /** `login`: Tailscale's sign-in page for the gateway; signing in and approving there registers it. */
  loginUrl?: string;
  /** `failed`, why the gateway can't run on this hub at all, or (`connected`) why it won't last a restart, in plain words. */
  problem?: string;
  status: TailnetStatus;
  /** `connected`: the tailnet's name, as its admin console shows it. */
  tailnet?: string;
};

export type TailnetConnectInput = { [key: string]: unknown };

export type TailnetDisconnectInput = { [key: string]: unknown };

export type TailnetGetInput = { [key: string]: unknown };

/**
 * Where a connection's sign-in sends the browser back to a self-hosted workspace: its https address when it has one, else
 * fleetd's return page (`returnPage`, on by default), which forwards the browser to the workspace's own address.
 */
export type SignIns = {
  /** The workspace's https address: its https `--url`, or a Tailscale Serve front. Sign-ins come back here when set. */
  https?: string;
  /** Whether sign-ins come back through fleetd's return page while the workspace has no https address. */
  returnPage: boolean;
  /** fleetd's return page, `https://accounts.fleetd.dev/oauth/return` unless the workspace runs with its own. */
  returnPageUrl: string;
};

export type SignInDismissInput = {
  requestId: ChatRequestId;
};

export type SignInDismissOutput = {
  next?: string;
  request: HumanRequest;
  truncated?: boolean;
};

export type SignInsGetInput = { [key: string]: unknown };

export type SignInsSetInput = {
  /** Whether sign-ins come back through fleetd's return page while the workspace has no https address. */
  returnPage: boolean;
};

export type HttpsAddressAddInput = { [key: string]: unknown };

export type Role = "read" | "operate" | "admin";

/** Landed changes per route. */
export type RouteCounts = {
  direct: number;
  fleetdByHand: number;
  outside: number;
  train: number;
};

/** Lines changed by one route's landed changes, for the share's tooltip (the share itself is by count). */
export type RouteLines = {
  additions: number;
  deletions: number;
  route: MergeRoute;
};

/** Why a run ended, so a node going away reads apart from a person stopping it. Set once the run is no longer active. */
export type KnownRunEnd =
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
  | "stalled";
/** KnownRunEnd, or a value from a newer hub. */
export type RunEnd = KnownRunEnd | (string & {});

/** A rule the default text carries, found in a text by `needle` (a case-insensitive regex). */
export type SafetyRule = {
  enforced: Enforcement;
  /** Stable, e.g. `secrets-via-ask`. */
  id: string;
  label: string;
  needle: string;
  /** In `PromptDetail`: whether the effective text still matches `needle`. */
  present?: boolean;
};

/**
 * Why a hosted sandbox provider's key failed its last check, as a word the app acts on: `invalid_key` (the provider
 * refused it), `limit` (the account is at its plan's limit), `billing` (the account can't pay), `unreachable` (the
 * provider didn't answer), `failed` (anything else, or no machine could test it).
 */
export type KnownSandboxCheckReason = "invalid_key" | "limit" | "billing" | "rate" | "unreachable" | "failed";
/** KnownSandboxCheckReason, or a value from a newer hub. */
export type SandboxCheckReason = KnownSandboxCheckReason | (string & {});

/** The last check of a provider's key (`sandbox_connect`, `sandbox_test`): never the key, nor any part of it. */
export type SandboxCheck = {
  at: Timestamp;
  /** What to do about a failed check, in plain words. */
  fix?: string;
  /** What failed, in plain words, with the key masked. Absent while it works. */
  message?: string;
  ok: boolean;
  reason?: SandboxCheckReason;
};

export type SandboxConnectInput = {
  /** How many of the team's agents may run there at once; absent keeps the one set, else 5. */
  limit?: number;
  provider: SandboxProvider;
  /** `{"key":"<the provider's API key>"}`, sealed (crypto_box_seal) to `boxPubKey`, base64. */
  sealed: string;
};

export type SandboxDisconnectInput = {
  provider: SandboxProvider;
};

export type SandboxGetInput = { [key: string]: unknown };

/** A hosted sandbox provider a team connects with its own key. */
export type KnownSandboxProvider = "boat";
/** KnownSandboxProvider, or a value from a newer hub. */
export type SandboxProvider = KnownSandboxProvider | (string & {});

/** One hosted sandbox provider as the hub keeps it. */
export type SandboxProviderState = {
  /** Absent before the first check, and while not connected. */
  check?: SandboxCheck;
  connected: boolean;
  /** How many of the team's agents may run there at once, across its machines; 0 while not connected. */
  limit: number;
  provider: SandboxProvider;
  /** Its sandboxes live now, across the team's machines; absent while not connected, and from older hubs. */
  running?: number;
  /** What is wrong with it now, as a machine that makes its sandboxes found it; absent while all is well. */
  trouble?: ProviderTrouble;
};

/**
 * What a machine found wrong with a connected provider just now: `start`, it refused a sandbox or one didn't come up
 * there, so none is asked of it until `until`; `keep_alive`, its running sandboxes couldn't be kept running.
 */
export type KnownProviderTroubleKind = "start" | "keep_alive";
/** KnownProviderTroubleKind, or a value from a newer hub. */
export type ProviderTroubleKind = KnownProviderTroubleKind | (string & {});

/** A provider's trouble now, in plain words: never a path, a status code or any part of the key. */
export type ProviderTrouble = {
  /** What to do about it, in plain words. */
  fix?: string;
  /** When fleetd's computers start again after refusing for their account's limit (its starts a day, its rate). */
  freeAt?: Timestamp;
  /** What is wrong: "fleetd's computers refused: billing isn't set up on the account". */
  message: string;
  reason: SandboxCheckReason;
  /** When its agents are tried there again by themselves; only for `start`. */
  until?: Timestamp;
  what: ProviderTroubleKind;
};

export type SandboxSetInput = {
  limit: number;
  provider: SandboxProvider;
};

/**
 * Where the team's agents and their Linux screens (browser, Linux desktop, Android) run: `ours_first`, the team's
 * machines, then the connected providers in order once theirs are full; `ours_only`, the team's machines alone; or a
 * provider's id, that provider alone.
 */
export type KnownLinuxPlace = "ours_first" | "ours_only" | "boat";
/** KnownLinuxPlace, or a value from a newer hub. */
export type LinuxPlace = KnownLinuxPlace | (string & {});

export type SandboxWhereSetInput = {
  linux: LinuxPlace;
};

/**
 * The team's hosted sandbox accounts: every provider, in the one fixed order agents go to the connected ones once the
 * machines' own slots are full.
 */
export type SandboxState = {
  /** The hub's own box key (X25519, base64): `sandbox_connect`'s `sealed` is sealed to it. */
  boxPubKey: string;
  /**
   * Whether the team's machines place agents in hosted sandboxes: false while this fleetd has no hosted kind yet, and
   * the keys and limits are kept for the update that brings it.
   */
  placing: boolean;
  providers: SandboxProviderState[];
  /** What runs where › Linux machine; absent from a hub before the pick, which places as `ours_first`. */
  linux?: LinuxPlace;
  /**
   * The providers are fleetd's computers (a fleetd cloud team), not an account of the team's own: no key to
   * connect, test or remove, and `linux` is always sent. Absent: the team's own keys.
   */
  provided?: boolean;
  /**
   * Each provider fleetd removed that this hub had connected, as one plain line saying so and what runs instead,
   * for 30 days after the update that removed it. Absent when there is none, and from older hubs.
   */
  removed?: string[];
};

export type SandboxTestInput = {
  provider: SandboxProvider;
};

export type ScreenEndInput = {
  sessionId?: BrowserSessionId;
  waitId?: string;
};

export type ScreenEndOutput = {
  next?: string;
  session?: BrowserSession;
  truncated?: boolean;
};

export type ScreenOpenInput = {
  kind?: SessionKind;
  machineId: MachineId;
  /**
   * A PR of the project's whose CI build is installed in the screen before it is yours (Android; iOS refuses it
   * until the shared Mac). Refused at once when the PR's head has no such build.
   */
  pr?: ScreenPr;
  projectRef: ProjectRef;
  /** Kind ios: which simulator, from the Mac's `sims`; absent, a plain iPhone on the newest iOS. */
  sim?: ScreenSim;
  wait?: boolean;
};

export type ScreenOpenOutput = {
  next?: string;
  /** The screen, live with the caller in control. Absent while it waits. */
  session?: BrowserSession;
  truncated?: boolean;
  /** Its place in line for the machine's next free slot. */
  waiting?: ScreenWait;
};

/** A phone screen's light or dark appearance. */
export type KnownScreenAppearance = "light" | "dark";
/** KnownScreenAppearance, or a value from a newer hub. */
export type ScreenAppearance = KnownScreenAppearance | (string & {});

/**
 * A device control on a phone screen: turn it a quarter left or right, shake it, press home or lock, set light or
 * dark (`value`), set its text size (`value`, a Dynamic Type size), take a screenshot, set its location (`value`
 * "lat,lon"), fold it (`value`, one of the session's `folds`), or go back (Android).
 */
export type KnownScreenControl =
  | "rotate_left"
  | "rotate_right"
  | "shake"
  | "home"
  | "lock"
  | "appearance"
  | "text_size"
  | "screenshot"
  | "location"
  | "fold"
  | "back";
/** KnownScreenControl, or a value from a newer hub. */
export type ScreenControl = KnownScreenControl | (string & {});

export type ScreenControlInput = {
  control: ScreenControl;
  sessionId: BrowserSessionId;
  /** `appearance`: light or dark; `text_size`: a Dynamic Type size; `location`: "lat,lon"; `fold`: one of the session's `folds`. */
  value?: string;
};

export type ScreenControlOutput = {
  next?: string;
  /** The screen after it, its orientation, fold and appearance as they are now. */
  session?: BrowserSession;
  /** `screenshot`: the screen's own picture, at the device's full size. */
  screenshot?: ScreenShot;
  truncated?: boolean;
};

/** Which way a phone screen is turned: upright, or a quarter turn with its top to the left or the right. */
export type KnownScreenOrientation = "portrait" | "landscape_left" | "landscape_right" | "portrait_upside_down";
/** KnownScreenOrientation, or a value from a newer hub. */
export type ScreenOrientation = KnownScreenOrientation | (string & {});

/** A screenshot of a phone screen (`screen_control` screenshot). */
export type ScreenShot = {
  dataB64: string;
  height: number;
  /** "image/png". */
  mime: string;
  width: number;
};

/** The simulator a person's iOS screen starts (`screen_open` kind ios). */
export type ScreenSim = {
  /** A SimModel's `id`. */
  model: string;
  /** One of the model's runtimes' `id`; absent, its newest. */
  runtime?: string;
};

/**
 * A PR of the project's for a person's screen (`screen_open`): its CI build is installed in an iOS or Android screen
 * before the person gets it. The build is the newest artifact of a CI run on the PR's head whose name says `ios` (a
 * zipped simulator `.app`) or `android`/`apk` (an `.apk`).
 */
export type ScreenPr = {
  number: number;
  repo: GitRepo;
};

/** Where a person's screen is on its way (`screen_open`, [`ScreenWait`]). */
export type KnownScreenStage = "waiting" | "starting" | "installing" | "failed";
/** KnownScreenStage, or a value from a newer hub. */
export type ScreenStage = KnownScreenStage | (string & {});

/**
 * A live session's picture for the Screens page (`screen_thumb`): one of its frames, made small (at most
 * [`THUMB_SIDE`] pixels a side), a few a minute while an app shows the page (`screen_thumbs`).
 */
export type ScreenThumb = {
  /** When the hub took the frame. */
  at: Timestamp;
  height: number;
  /** A JPEG, base64. */
  jpegB64: string;
  sessionId: BrowserSessionId;
  width: number;
};

/**
 * A person's `screen_open` waiting for a slot on a full machine: it takes the next one free there, ahead of every
 * agent's start, and gives up after [`SCREEN_WAIT_MINUTES`].
 */
export type ScreenWait = {
  /** People's waits for that machine before this one. */
  ahead: number;
  /** Why it failed, in a line; gone with `screen_end` and its waitId. */
  error?: string;
  kind: SessionKind;
  machineId: MachineId;
  /** The PR whose build goes into the screen when it opens. */
  pr?: ScreenPr;
  projectRef: ProjectRef;
  since: Timestamp;
  /** Where it is on its way: in line for a slot (the default), starting, installing a PR's build, or failed. */
  stage?: ScreenStage;
  /** The screen's thread, once it starts: its session lists under it, and is the person's once this is gone. */
  threadId?: ThreadId;
  waitId: string;
};

/** `screen.wait`: a person's screen on its way moved a stage, opened (it is gone) or failed. browser_sessions reads it. */
export type ScreenWaitEventData = {
  projectRef: ProjectRef;
  /** Absent once it is gone: opened, or given up. */
  stage?: ScreenStage;
  waitId: string;
};

export type ScreensCountInput = { [key: string]: unknown };

export type ScreensCountOutput = {
  /** Live screens whose agent asked for a person (`request_takeover`) and has no one yet. */
  asking: number;
  /** Live screens, those asking for a person included. */
  live: number;
  next?: string;
  truncated?: boolean;
};

/** What kind of device a simulator model is. */
export type KnownSimFamily = "iphone" | "ipad" | "foldable";
/** KnownSimFamily, or a value from a newer hub. */
export type SimFamily = KnownSimFamily | (string & {});

/** A simulator model the agents' Mac can start, from its Xcode's device types. */
export type SimModel = {
  family: SimFamily;
  /** simctl's device type id: `com.apple.CoreSimulator.SimDeviceType.iPhone-17`. */
  id: string;
  /** "iPhone 17", "iPhone Duo". */
  name: string;
  /** The OS versions it runs on that Mac, newest first. */
  runtimes: SimRuntime[];
};

/** The agents' Mac's simulators for people: the models it offers, and how many of its budget are booted. */
export type SimModels = {
  /** Simulators booted now, people's and agents'. */
  live: number;
  /** The most booted at once. */
  max: number;
  models: SimModel[];
};

/** An OS a simulator model runs. */
export type SimRuntime = {
  /** simctl's runtime id: `com.apple.CoreSimulator.SimRuntime.iOS-27-2`. */
  id: string;
  /** "iOS 27.2". */
  name: string;
};

export type SealedSecret = string;

export type SecretEnvEntry = {
  name: EnvName;
  secretKey: DecisionKey;
  /** For a command of an order: the order's variable it reads (its Vault or order: name), when that isn't secretKey's
   * default name (stripe.key reads STRIPE_KEY). */
  envName?: EnvName;
};

/** 8 lowercase hex characters: the sha256 prefix of the plaintext */
export type SecretFingerprint = string;

/** A secret request: the secret's name and where the node writes it. */
export type SecretRequest = {
  /** An env: or order: sink's variable, when not the one the key names (`secret_env_name`). */
  envName?: EnvName;
  /** Set once the node has written the sink; the value itself never reaches the hub in plain text. */
  fingerprint?: SecretFingerprint;
  /** The secret's name, a dotted slug such as "stripe.test_key". */
  key: DecisionKey;
  /**
   * The key the app seals the value to: the hub's own box key, for a sink the vault keeps (`env:`, `file:`,
   * `order:`). Absent: the sink machine's, as before.
   */
  sealTo?: BoxPublicKey;
  sink: SecretSink;
};

/**
 * The lead needs a secret. The app shows a masked field; the value never enters the transcript: it is sealed to the
 * sink's machine and answered with `secret_submit`, naming `requestId`. Only its fingerprint comes back.
 */
export type SecretRequestItem = {
  answeredAt?: Timestamp;
  /** The key name of the person who answered. */
  by?: string;
  /** An `env:` sink: the variable it writes, when not the one `name` gives (`secrets::secret_env_name`). */
  envName?: EnvName;
  /** Once stored. */
  fingerprint?: SecretFingerprint;
  /** The secret's key, e.g. `stripe.test_key`. */
  name: string;
  /** Why it is open again, or why it could not be stored. */
  note?: string;
  requestId: ChatRequestId;
  /** The key a sign-in form's box is sealed to: the workspace's own (secret_submit). Absent: the sink machine's. */
  sealTo?: BoxPublicKey;
  /** A project's secure input (`fill:` sink): the site, the field and why; what is typed fills that field, once. */
  secureInput?: SecureInput;
  sink: SecretSink;
  state: SecretRequestState;
  /** One line: why the lead needs it. */
  text: string;
};

export type KnownSecretRequestState = "open" | "stored" | "withdrawn";
/** KnownSecretRequestState, or a value from a newer hub. */
export type SecretRequestState = KnownSecretRequestState | (string & {});

export type SecretSink = string;

export type SecretSinkKind = "env" | "file" | "order" | "fill";

export type SecretSubmitInput = {
  requestId: ChatRequestId;
  /**
   * A sign-in form's "Save to Vault": once it filled, the workspace keeps the login in the team vault for that
   * site. Absent: false.
   */
  save?: boolean;
  /** Sealed in the desktop app to the sink machine's `box_pub_key` (see Machine). */
  sealed: SealedSecret;
};

export type SecretSubmitOutput = {
  fingerprint: SecretFingerprint;
  next?: string;
  requestId: ChatRequestId;
  truncated?: boolean;
};

/** A secure input as its request keeps it. */
export type SecureInput = {
  /** When it was filled; absent until then. A secure input fills once. */
  filledAt?: Timestamp;
  label: string;
  ref?: OpReference;
  /** The browser session that asked, the one it fills in. */
  sessionId: BrowserSessionId;
  /** A sign-in form, instead of one field: the person gives the login (or the code) and may save it to the vault. */
  signIn?: SignInForm;
  site: SecureInputSite;
  target: string;
  why: string;
};

/** The site the field is on. */
export type SecureInputSite = {
  /** The page's host: `passport.gov.example`. The value fills only on it (and its subdomains). */
  domain: ShopDomain;
  /** Its name, as it calls itself. */
  name: string;
};

/** A sign-in form's field: the login's username or email, its password, or a one-time code the site sent. */
export type SignInField = "username" | "password" | "otp";

/**
 * A sign-in form (request_sign_in): the fields the page asks for, in the order they fill, and the vault login it
 * was saved as, once it was. `held`: the person gave it but its page couldn't be typed in then, why; fleetd keeps
 * what they gave sealed on the session's machine and its agent, woken, has it filled there.
 */
export type SignInForm = {
  fields: SignInField[];
  saved?: SignInSaved;
  held?: string;
};

/** The team vault login a sign-in form was saved as. */
export type SignInSaved = {
  itemId: VaultItemId;
  label: string;
};

/** A kind of session a machine can host. */
export type KnownSessionHost = "browser" | "android" | "ios" | "desktop" | "mac";
/** KnownSessionHost, or a value from a newer hub. */
export type SessionHost = KnownSessionHost | (string & {});

/**
 * What a session drives: a fresh Chrome with an empty profile (`browser`, driven with agent-browser), or a fresh
 * `-read-only` copy of an Android emulator booted from its Quick Boot snapshot (`android`, driven with agent-device at
 * the copy's serial), or an X display of its own with a window manager (`linux_desktop`, driven with the agent's
 * `desktop` tool), in a fresh container or else beside a fresh home directory, or the agents' Mac's own screen (`mac`:
 * the GUI session of the Mac's standard `agents` user, shared by agents at once (one per app; one at a time for
 * pointer and keys), driven with the `desktop` tool and agent-desktop). `ios` is a legacy value (D298): past iOS
 * screens' rows and recordings still read as it, and a
 * new one is refused with [`IOS_GONE`], since iOS simulators are the agents' Mac's (`mac sim`). Every kind shares the
 * session tools, the action log, the video and the hub's storage; only a browser recording has a `dom` file, and an
 * iOS, Android or Linux desktop one's video is `video_mp4`. A node hosts android sessions when it lists the `session_android` capability and
 * desktop ones when it lists `session_linux_desktop`; a Mac screen where its `mac` host check is ready.
 */
export type KnownSessionKind = "browser" | "android" | "ios" | "linux_desktop" | "mac";
/** KnownSessionKind, or a value from a newer hub. */
export type SessionKind = KnownSessionKind | (string & {});

/** `session_prompt_get`: exactly what a session was told at its start. */
export type SessionPrompt = {
  /** Tools the node's runner never offers a fleetd session. */
  disallowedTools: string[];
  machineId: MachineId;
  projectRef?: ProjectRef;
  refs: SessionPromptRef[];
  startedAt: Timestamp;
  /** The exact first message. */
  text: string;
  /** The text's full git blob SHA. */
  textSha: string;
  threadId: ThreadId;
};

export type SessionPromptGetInput = {
  machineId: MachineId;
  threadId: ThreadId;
};

export type SessionPromptGetOutput = {
  next?: string;
  session: SessionPrompt;
  truncated?: boolean;
};

/** One prompt a session pinned at its start; every later message to it renders from this text. */
export type SessionPromptRef = {
  id: PromptId;
  ref: PromptRef;
  scope: PromptScope;
};

/** A port on one machine, open at its own address to the workspace's signed-in members only, until it ends. */
export type ShareLink = {
  createdAt: Timestamp;
  /** Who made it: a person, or an agent and the person whose work it was. */
  createdBy: AuditActor;
  /** When it stops opening; renewing moves it. */
  expiresAt: Timestamp;
  /** What it shows, in the maker's words ("The login page"). */
  label?: string;
  machineId: MachineId;
  /** 12 of a-z0-9: the first label of its address. */
  name: string;
  port: number;
  /** The bot whose agent made it. */
  projectRef?: ProjectRef;
  /** The agent's session that made it; on fleetd's computers, which computer the port is on. */
  threadRef?: ThreadRef;
  /** `https://<name>.<preview address>`. It opens signed in only through `share_link_open`. */
  url: string;
};

/**
 * `share_port`: a person's device turns a port on one of the workspace's machines into a share link (an agent's
 * comes from its own session's machine, through agent-mcp). A port that is already shared gives its link, renewed.
 */
export type SharePortInput = {
  label?: string;
  machineId: MachineId;
  /** How long it lasts; default 120, at most 1440. */
  minutes?: number;
  port: number;
};

export type SharePortOutput = {
  link: ShareLink;
};

export type ShareLinksListInput = { [key: string]: unknown };

export type ShareLinksListOutput = {
  /** Whether links open in this workspace: an admin's switch. */
  enabled: boolean;
  /** Open ones, newest first. */
  links: ShareLink[];
  /** Where links live (`https://preview.example.com`); absent while none is set, which a self-hosted admin sets. */
  previewUrl?: string;
};

export type ShareLinkRenewInput = {
  /** From now; default 120, at most 1440. */
  minutes?: number;
  name: string;
};

export type ShareLinkRenewOutput = {
  link: ShareLink;
};

export type ShareLinkRevokeInput = {
  name: string;
};

export type ShareLinkRevokeOutput = { [key: string]: unknown };

/**
 * `share_link_open`: the link's address with a one-time code that signs this person in on it for a while. The port is
 * checked first: while nothing answers there it says so (`stopped`) instead.
 */
export type ShareLinkOpenInput = {
  name: string;
  /** Start the link's server again (its agent's `command`) when its port doesn't answer, then open it. */
  restart?: boolean;
  /** A path on the preview to land on; default `/`. */
  to?: string;
};

export type ShareLinkOpenOutput = {
  /** Whether Restart can start its server again: its agent shared the command that starts it. With `stopped` only. */
  restartable?: boolean;
  /** Nothing answers on the link's port: the preview stopped, and there is no `url`. */
  stopped?: boolean;
  /** Good once, for a minute; absent while `stopped`. */
  url?: string;
  /** After a Restart that didn't bring it back, why, in plain words. */
  why?: string;
};

/** The workspace's share links: on or off, and (self-hosted) where they live. Owners and admins only. */
export type ShareLinksSettingsSetInput = {
  enabled?: boolean;
  /** An https origin of its own, never the workspace's address or a parent of it; empty clears it. */
  previewUrl?: string;
};

export type ShareLinksSettingsSetOutput = {
  enabled: boolean;
  previewUrl?: string;
};

/** A share link's card in chat: "Open preview". The app asks for its address (`share_link_open`); none is in the block. */
export type PreviewBlock = {
  label?: string;
  name: string;
  port?: number;
};

/**
 * A field for what the provider gives back. A secret one is sealed on the admin's device, never sent in the clear and
 * never shown again.
 */
export type SetupField = {
  label: string;
  /** A pasted file (a JSON key): several lines. */
  multiline?: boolean;
  name: string;
  /** Where a secret is sealed to, when not every machine. */
  note?: string;
  optional?: boolean;
  placeholder?: string;
  secret?: boolean;
};

/**
 * What a lead's setup call changed. `look` is the icon, picture or color; `env` the plain variables;
 * `vault_shared` who uses one of its vault variables (`vault_share`).
 */
export type KnownSetupChangeKind = "repo_added" | "repo_removed" | "title" | "look" | "setup" | "env" | "archived" | "vault_shared";
/** KnownSetupChangeKind, or a value from a newer hub. */
export type SetupChangeKind = KnownSetupChangeKind | (string & {});

/**
 * What a lead changed about its project's setup (`repo_add`, `repo_remove`, `project_setup`), as a line in the
 * project's chat. A person takes it back with `project_setup_undo`.
 */
export type SetupChanged = {
  kind: SetupChangeKind;
  /** The repo it added or removed, or the variables it set or removed. */
  names?: string[];
  undone?: boolean;
};

/** Where a step sits in the list. */
export type KnownSetupGroup = "accounts" | "people" | "hub";
/** KnownSetupGroup, or a value from a newer hub. */
export type SetupGroup = KnownSetupGroup | (string & {});

export type SetupInput = string;

/** A provider's page, opened in the browser. */
export type SetupLink = {
  label: string;
  url: string;
};

export type SetupListInput = { [key: string]: unknown };

export type SetupListOutput = {
  next?: string;
  /** Required steps not done: agents can't run until none is left. */
  requiredLeft: number;
  steps: HubSetupStep[];
  truncated?: boolean;
};

/** When a step must be done. Nothing blocks using fleetd before then. */
export type SetupNeed = {
  kind: "required";
} | {
  kind: "before";
  what: string;
} | {
  kind: "optional";
};

/** One numbered part of a step: what to open, then what to fill in there. */
export type SetupPart = {
  links?: SetupLink[];
  note?: string;
  /** The step works without it. */
  optional?: boolean;
  title: string;
  values?: SetupValue[];
};

/** Read from the step's checks, never from how far a wizard got. */
export type KnownSetupStatus = "done" | "todo" | "look";
/** KnownSetupStatus, or a value from a newer hub. */
export type SetupStatus = KnownSetupStatus | (string & {});

/** One step of adding or removing a machine. */
export type SetupStep = {
  /** The command as you would run it yourself (over ssh for another machine); absent for the hub's own wait. */
  command?: string;
  /** The last lines it printed: a short answer when done, its output and the fix when failed. */
  output?: string;
  state: SetupStepState;
  /** What goes to the command's stdin, described: "the fleetd binary (31 MB)", never the one-time token. */
  stdin?: string;
  /** "install fleetd 0.4.0", "wait until builder-1 is online". */
  title: string;
};

/** The steps, in the order they are listed. */
export type KnownSetupStepId = "address" | "machines" | "tailscale" | "claude" | "github" | "people" | "onepassword" | "mac" | "sandboxes";
/** KnownSetupStepId, or a value from a newer hub. */
export type SetupStepId = KnownSetupStepId | (string & {});

export type SetupStepState = "running" | "done" | "failed" | "planned";

export type SetupTestInput = {
  step: SetupStepId;
};

export type SetupTestOutput = {
  next?: string;
  /** The step, read from its checks as they are now. */
  step: HubSetupStep;
  truncated?: boolean;
};

/** A value for the provider's form, computed for this hub. */
export type SetupValue = {
  /** A command to run, rather than a value to paste. */
  command?: boolean;
  /** Filled in by fleetd (a manifest, a link): shown to read, never copied. */
  filled?: boolean;
  label: string;
  /** How to paste it, or where. */
  note?: string;
  /** Words, not a value: what to pick, tick or leave alone. */
  plain?: boolean;
  value: string;
};

/**
 * One way to complete a step: its doctor checks, `hub/<name>`, or `*\/<name>` for every machine's. Its status is the
 * worst of them.
 */
export type SetupWay = {
  checks: string[];
  /** Names the way where a step has several: "the hub's API key". */
  label?: string;
};

export type ShopDomain = string;

/** `sidebar.order`: whose sidebar order changed. */
export type SidebarOrderData = {
  personId: PersonId;
};

export type SidebarOrderGetInput = { [key: string]: unknown };

export type SidebarOrderGetOutput = {
  next?: string;
  /**
   * The caller's projects in the order they put them, by ref; empty until they move one. A project it doesn't name
   * goes after the ones it does.
   */
  order: ProjectRef[];
  truncated?: boolean;
};

export type SidebarOrderSetInput = {
  /** The caller's projects in their new order; it replaces the one before. */
  order: ProjectRef[];
};

export type SidebarOrderSetOutput = {
  next?: string;
  order: ProjectRef[];
  truncated?: boolean;
};

/** Who wrote a version of a hub-kept skill. */
export type SkillAuthor = "agent" | "person";

export type SkillDeleteInput = {
  name: SkillName;
  /** Required with scope project. */
  projectRef?: ProjectRef;
  scope: SkillScope;
};

export type SkillDeleteOutput = {
  next?: string;
  ok: true;
  truncated?: boolean;
};

export type SkillGetInput = {
  name: SkillName;
  origin: SkillOrigin;
  /** Required for every origin but global. */
  projectRef?: ProjectRef;
  /** A hub-kept skill's older version, from `versions`: its text instead of the current one. */
  version?: number;
};

export type SkillGetOutput = {
  next?: string;
  skill: SkillSummary;
  text: string;
  truncated?: boolean;
  /** A hub-kept skill's versions, newest first, without their texts (`version` reads one). */
  versions?: SkillVersion[];
};

/**
 * Where an installed skill came from, pinned: Update fetches the same source again and moves the pin. Nothing
 * updates on its own.
 */
export type SkillInstall = {
  /** The commit the files are from. */
  commit: string;
  installedAt: Timestamp;
  /** The skill's folder in the repo; empty for a repo that is one skill. */
  path: string;
  /** The branch or tag followed; `HEAD` for the default branch. */
  ref: string;
  /** As given: `owner/repo`, `owner/repo@skill`, a GitHub URL (`/tree/<ref>/<path>` too) or any git URL. */
  source: string;
  /** What was cloned. */
  url: string;
};

export type SkillInstallInput = {
  /** Required with scope project. */
  projectRef?: ProjectRef;
  scope: SkillScope;
  /** Only this skill of the source; absent, every skill it has. */
  skill?: SkillName;
  source: string;
};

export type SkillInstallOutput = {
  installed: SkillSummary[];
  next?: string;
  truncated?: boolean;
};

/** Lowercase letters, digits and single hyphens, at most 64 characters */
export type SkillName = string;

export type SkillOffInput = {
  name: SkillName;
  off: boolean;
  projectRef: ProjectRef;
};

export type SkillOffOutput = {
  next?: string;
  ok: true;
  truncated?: boolean;
};

/** Where a skill comes from, in precedence order: on a name clash the first wins. */
export type SkillOrigin = "repo_agents" | "repo_claude" | "project" | "global";

export type SkillRevertInput = {
  name: SkillName;
  /** Required with scope project. */
  projectRef?: ProjectRef;
  scope: SkillScope;
  version: number;
};

export type SkillRevertOutput = {
  next?: string;
  skill: SkillSummary;
  truncated?: boolean;
};

/**
 * A chat line's skill: a lead saved or changed one (`skill_save`), or installed one (`skill_install`). The app links
 * it to the skill's view.
 */
export type SkillSaved = {
  /** Its first version. */
  created: boolean;
  /**
   * Installed: the source as the lead gave it, at the commit it is pinned to (`owner/repo@<12 hex>`). `why` then
   * says the same, for an app that doesn't know this field.
   */
  installed?: string;
  name: SkillName;
  version: number;
  why: string;
};

/** The hub's two scopes, which a person (and a lead's `skill_install`) writes. */
export type SkillScope = "project" | "global";

export type SkillSetInput = {
  /** Refuse when a skill of that name is already in the scope (New). */
  create?: boolean;
  name: SkillName;
  /** Required with scope project. */
  projectRef?: ProjectRef;
  scope: SkillScope;
  text: string;
  /** The person's one line on the change, kept with its version. */
  why?: string;
};

export type SkillSetOutput = {
  next?: string;
  skill: SkillSummary;
  truncated?: boolean;
};

/** One skill as Settings → Skills and the composer list it. */
export type SkillSummary = {
  /**
   * A hub-kept skill's newest version: who changed it last, when and why. Absent for a repo skill, and for one
   * written before versions were kept and not since.
   */
  changed?: SkillVersion;
  /** From the frontmatter; empty when it has none. */
  description: string;
  /** The folder's other files, folder-relative. */
  files?: string[];
  /** Installed from a source. */
  install?: SkillInstall;
  /** Listed for a project: when one of its sessions last ran it with the Skill tool (its lead's). */
  lastUsedAt?: Timestamp;
  name: SkillName;
  /** Listed for a project: the person turned it off there (`skill_off`), so its sessions don't get it. */
  off?: boolean;
  origin: SkillOrigin;
  /** A repo skill: its `SKILL.md`, repo-relative. */
  path?: string;
  /** The origin whose skill of the same name sessions get instead. */
  shadowedBy?: SkillOrigin;
  updatedAt?: Timestamp;
};

export type SkillUpdateInput = {
  name: SkillName;
  /** Required with scope project. */
  projectRef?: ProjectRef;
  scope: SkillScope;
};

export type SkillUpdateOutput = {
  next?: string;
  skill: SkillSummary;
  truncated?: boolean;
  /** The pin moved: the source had a newer commit. */
  updated: boolean;
};

/**
 * One version of a hub-kept skill's `SKILL.md`: every write keeps one (a lead's save, a person's edit or revert, an
 * install), the newest [`SKILL_VERSIONS_KEPT`] of them.
 */
export type SkillVersion = {
  at: Timestamp;
  author: SkillAuthor;
  /** The lead's project's title, or the person's name. */
  by: string;
  /** 1 for its first, one more for each after; a revert is a new version too. */
  version: number;
  /** The one line its author gave: a lead always gives one; a person may. */
  why?: string;
};

export type SkillsListInput = {
  projectRef?: ProjectRef;
};

export type SkillsListOutput = {
  next?: string;
  /** Why the repo's skills are missing from the list (the machine is offline, or its node can't list them). */
  repoUnavailable?: string;
  /** In precedence order, then by name. */
  skills: SkillSummary[];
  truncated?: boolean;
};

/** Merges that are not landed changes, by why. */
export type SkipCount = {
  n: number;
  why: SkipWhy;
};

/** Why a merge into the repo is not a landed change. These are counted in the tooltips, never silently dropped. */
export type KnownSkipWhy = "bot" | "other_base" | "merge_back";
/** KnownSkipWhy, or a value from a newer hub. */
export type SkipWhy = KnownSkipWhy | (string & {});

/** A span a machine spent asleep, epoch milliseconds; `machine.slept` carries the same fields as its data. */
export type SleptSpan = {
  fromMs: number;
  toMs: number;
};

export type SlotState = {
  /** Agents running at once across every project: `fleetCap` when set, else the sum of the machines' caps. */
  cap: number;
  /** The fleet cap a person (or an older hub) saved; absent: none beyond the machines' own caps. */
  fleetCap?: number;
  /** Each connected hosted provider, in the order agents go to them: its sandboxes live now and what is wrong there. */
  hosted?: SlotHosted[];
  perMachine?: SlotStatePerMachine[];
  perProject: SlotStatePerProject[];
  queued: number;
  used: number;
};

/** A connected hosted provider on the board. */
export type SlotHosted = {
  /** Its limit: how many of the team's agents may run there at once. */
  limit: number;
  provider: SandboxProvider;
  /** Its sandboxes live now, across the team's machines. */
  running: number;
  trouble?: ProviderTrouble;
};

/** One machine's share of the board: what it fits, and what runs there. */
export type SlotStatePerMachine = {
  /**
   * What the machine fits: one agent per CPU less a reserve, and 2 GB of memory each after the OS's share, at
   * most 64.
   */
  auto: number;
  /** The most agents that run on it at once: a person's setting for the machine, else `auto`. */
  cap: number;
  /** New agents its free disk has room for now, above the guard's floor; absent while the node reports no disk. */
  diskRoom?: number;
  machineId: MachineId;
  /** A person's setting for the machine (`cap_set`); absent: it runs `auto`. */
  maxAgents?: number;
  /** Agents running there now. */
  running: number;
  /** Where its agents run: in VMs, or as plain processes and why; absent from a node that doesn't say. */
  sandbox?: SlotSandbox;
  /** The term that sets `auto`, e.g. "memory 18 GB, about 2 GB an agent" or "14 of 16 CPUs". */
  why: string;
};

/**
 * fleetd cloud reads this until its W760 pin move, and no node of this fleetd sends it (agents run on their machine).
 * Where the machine's agents run, as its node last said: in a VM of their own each (`microvm`), or as plain processes
 * (`process`) with the reason, the command that fixes it where a person has one, and `expected` when that is by choice
 * or the machine's design (turned off, macOS). Absent from a node that doesn't say (older, or the agents' Mac).
 */
export type SlotSandbox = {
  /**
   * In VMs, but only agents on a Claude account of their bot's: the machine signs in to Claude with its own login,
   * which never goes into a VM, so a bot with none runs its agents as plain processes there.
   */
  accountsOnly?: boolean;
  /**
   * What a person looks into only when they want to (the last VM's console when one didn't come up), behind the
   * plain `why`: never in it. Cut with an ellipsis past 2000 characters.
   */
  detail?: string;
  /** The plain processes are by choice or the machine's design: nothing to fix. */
  expected?: boolean;
  /** The command that fixes it, run on the machine. */
  fix?: string;
  kind: "microvm" | "process";
  /** Why its agents run as plain processes, whole (cut with an ellipsis past 600 characters). */
  why?: string;
};

export type SlotStatePerProject = {
  /**
   * The most of the project's agents (its tasks: writers, readers, reviewers) that run at once; its lead is not
   * one. Until set, the default: its machine's `cap`, within the fleet cap.
   */
  maxAgents: number;
  /**
   * A person set the project's own max; false: it follows the default. Absent from a hub before this, which
   * listed a project only once set or busy.
   */
  own?: boolean;
  projectRef: ProjectRef;
  /** Its agents waiting for a slot, paused ones included. */
  queued: number;
  /** Its agents running now. Above `maxAgents` right after the cap was lowered: nothing is stopped for it. */
  running: number;
};

/** `source.fresh`. */
export type SourceFreshData = {
  source: string;
  /** How long it was stale. */
  staleMs: number;
};

/** The person's minutes from one source on one day. */
export type SourceMs = {
  ms: number;
  source: HumanSource;
  touches: number;
};

/** `source.stale`. */
export type SourceStaleData = {
  reason: string;
  sinceMs: number;
  source: string;
};

/** A stored span, as the tools return it. */
export type Span = {
  cat: Category;
  /** Absent while open. */
  endMs?: number;
  /** Exclusive time: the part no child covers. Absent while open and on envelopes. */
  exclMs?: number;
  exitCode?: number;
  extra?: SpanExtra;
  /** The program, e.g. "cargo test", "git push", "Read", "mcp__x__y". */
  family?: string;
  id: number;
  /** The item id in the thread (the runner's tool call or message id), for `thread_window`. */
  itemId?: string;
  kind: SpanKind;
  label?: string;
  /** `thread:<machine>/<thread>`, `change:<id>`, `requests:<order>`, `train:<repo>`, `fleet`, `order:<id>`. */
  lane: string;
  machineId?: MachineId;
  outBytes?: number;
  parent?: number;
  projectId?: ProjectId;
  runId?: string;
  startMs: number;
  status: SpanStatus;
  taskId?: TaskId;
  threadId?: ThreadId;
  workstreamId?: WorkstreamId;
};

/** Small per-kind facts. Every field is optional and bounded. */
export type SpanExtra = {
  /** Who answered, e.g. a key's label. Never a secret. */
  answeredBy?: string;
  attempt?: number;
  /** `run`: the result's cache-read input tokens. */
  cacheReadTokens?: number;
  /** `run`: the result's cache-write input tokens. */
  cacheWriteTokens?: number;
  /** `ci.check`: the check name and its page. */
  check?: string;
  /** `gap`: how many spans were lost. */
  count?: number;
  /** `run`: this run's reported API cost in USD (per-run delta, never a cumulative session total), when known. */
  costUsd?: number;
  decidedBy?: DecidedBy;
  durationApiMs?: number;
  /** `run`: the result line's `duration_ms` and `duration_api_ms`. */
  durationMs?: number;
  /** `wait.retry.api`: the HTTP status the runner retried on. */
  httpStatus?: number;
  /** `run`: the result's uncached input tokens. */
  inputTokens?: number;
  /** `wait.request`: the secret's key. */
  key?: string;
  /** `run`: the part of the run's tokens that went in requests long enough for the model's long-context price, each
   * counted as its whole is (`cacheReadTokens`, …). Absent: none, or the runner doesn't tell its requests apart. */
  longCacheReadTokens?: number;
  longCacheWriteTokens?: number;
  longInputTokens?: number;
  longOutputTokens?: number;
  /** `run`: the model id that ran the turn, when known. */
  model?: string;
  /** The node's own start stamp, kept when the clock offset was above 100 ms. */
  nodeStartMs?: number;
  outputTokens?: number;
  /** `run`: what the runner's process ran on: an API key its provider bills (the workspace's, or an added endpoint's), or a
   * person's own account. Absent: not known, on the machine's own sign-in or key, or from a machine that doesn't say. */
  paid?: "key" | "plan";
  /** `run`: its tokens may be at a long-context price and nothing says which, so without a reported cost it has none. */
  priceUnknown?: true;
  /** Free text from the source, e.g. a queue reason or a stop reason. */
  reason?: string;
  /** `wait.permission`: the node's request id, joined to the hub's approval request. */
  requestId?: string;
  /** `run`: the result's output tokens, the run's messages' together. */
  runOutputTokens?: number;
  /** `tool.*`: the runner's own figure for the call, when the result carries one. */
  runnerMs?: number;
  /** `wait.retry.*`: the delay the runner or the node announced. The span is the real wait. */
  statedDelayMs?: number;
  /** `model.message`. */
  stopReason?: string;
  thinkingTokens?: number;
  /** The tool's name, for tool and permission spans. */
  tool?: string;
  url?: string;
};

/**
 * What a span measures. Each kind belongs to exactly one [`Category`]. The code is the stored integer and
 * never changes; new kinds take new codes.
 */
export type SpanKind =
  | "model.thinking"
  | "model.output"
  | "tool.bash"
  | "tool.web"
  | "tool.mcp"
  | "tool.other"
  | "wait.retry.api"
  | "wait.retry.node"
  | "run.startup"
  | "compaction"
  | "queue.slot"
  | "queue.usage"
  | "queue.offline"
  | "wake.debounce"
  | "park.usage"
  | "change.review"
  | "change.rebase"
  | "change.ci"
  | "change.merge"
  | "idle"
  | "run"
  | "model.message"
  | "model.first_token"
  | "tool.read"
  | "tool.edit"
  | "tools.parallel"
  | "git"
  | "runner.other"
  | "run.unsplit"
  | "wait.offline"
  | "queue.lease"
  | "run.queued"
  | "wait.permission"
  | "wait.request"
  | "change.reviewing"
  | "change.fixing"
  | "change.held"
  | "change.queue"
  | "ci.check"
  | "ci.queue"
  | "change.blocked"
  | "intake.route"
  | "gap";

export type SpanStatus = "ok" | "failed" | "cancelled" | "incomplete";

/**
 * Work per 2 s bucket, oldest first, ending with the bucket that ends at `end_at`. A sample is
 * `min(255, 16 × items started + streamed chars / 32 + output tokens not streamed as text / 8)`; a bucket with
 * no frames is 0.
 */
export type Spark = {
  endAt: Timestamp;
  samples: number[];
};

/** One point of a tile's sparkline: the figure over one slice of the range. */
export type SparkPoint = {
  since: Timestamp;
  /** In the tile's unit. Absent when the slice has nothing to measure (no merges for a median). */
  value?: number;
};

export type SshHost = string;

/** Why a part is not live: its source went quiet past its cadence. */
export type StaleMark = {
  /** "no heartbeat from devbox for 4m", "GitHub not reached for 4m: …". */
  reason: string;
  /** The source's last good signal (a heartbeat, a GitHub answer, a train pass). */
  since: Timestamp;
};

/**
 * An override edited from an older default than the one this release ships. It stays in effect until the human
 * saves it again with `base` = `current.ref`, or resets it.
 */
export type StalePrompt = {
  /** The default it was edited from; absent when the file has no `base` or that text is unknown to this hub. */
  base?: PromptVersion;
  conflicts: boolean;
  current: PromptVersion;
  /** A line 3-way merge of base → current into yours; with `<<<<<<<` markers where they conflict. */
  merged: string;
  scope: PromptScope;
  yours: PromptVersion;
};

/** `"*"`: every machine. */
export type Star = "*";

/** Why a hosted start's last try failed, in one plain line, and when it is tried again by itself (none: it waits on
 * something else, such as the team's billing). */
export type StartFailed = {
  /** When fleetd's computers start again after refusing for their account's limit (its starts a day, its rate). */
  freeAt?: Timestamp;
  reason: string;
  retryAt?: Timestamp;
};

/**
 * A hosted session's start, step by step: its computer's image ready, its computer started, its files put in, the
 * agent started there, the message handed to it.
 */
export type KnownStartStep = "image" | "box" | "files" | "session" | "message";
export type StartStep = KnownStartStep | (string & {});

/** A project's items per group. Complete: the rows' `items` may stop at a cap; these never do. */
export type StatusCounts = {
  done: number;
  idle: number;
  inReview: number;
  landing: number;
  waitingOnYou: number;
  working: number;
};

export type StatusGetInput = {
  projectRef?: ProjectRef;
};

export type StatusGetOutput = {
  next?: string;
  /** With projectRef. */
  row?: ProjectStatusRow;
  /** Without projectRef: by title. */
  rows?: ProjectStatusRow[];
  truncated?: boolean;
};

/**
 * Which group a piece of work is in. Each follows from state the hub observed (a task's run, its thread, its PR on
 * the train, an open request), never from an agent's word.
 */
export type KnownStatusGroup = "waiting_on_you" | "in_review" | "working" | "landing" | "idle" | "done";
/** KnownStatusGroup, or a value from a newer hub. */
export type StatusGroup = KnownStatusGroup | (string & {});

/** One piece of a project's work: an agent and its PR, a PR no listed agent wrote, or something waiting on you. */
export type StatusItem = {
  /** When it last moved: its PR's or its agent's latest change, a request's creation. */
  at: Timestamp;
  group: StatusGroup;
  /** Its PR, when it has one: the app opens it in the project's panel when there is no agent. */
  pr?: StatusPr;
  /** The agent that does it: the app opens it in the project's panel. */
  taskId?: TaskId;
  title: string;
  /** What the group alone doesn't say: "CI failed", "usage limit: resumes 14:05", a request's text. */
  why?: string;
};

/** An item's PR. */
export type StatusPr = {
  number: number;
  repo: GitRepo;
  url: string;
};

/** One steer and its receipt. */
export type Steer = {
  /** Acknowledged: the agent's reply, first 200 characters. */
  ackExcerpt?: string;
  ackedAt?: Timestamp;
  by: SteerBy;
  deliveredAt?: Timestamp;
  /**
   * Plain words on the stage: "waiting for lab-b (until 14:30)", "held: usage resets 14:00", the failure, or
   * "sent (node older than 0.9)" when the node cannot report receipts.
   */
  detail?: string;
  /** Held for the task's next run (it isn't running), until that run carries it. */
  held?: boolean;
  how?: DeliveredHow;
  id: SteerId;
  mode: SteerMode;
  queuedAt: Timestamp;
  /** The node run id it was sent as; also the user message id in the thread. */
  runId: string;
  /** The first model request that carried it. */
  seenAt?: Timestamp;
  stage: SteerStage;
  /** `how = stopped`: one line on the step it stopped. */
  stoppedTool?: string;
  target: SteerTarget;
  text: string;
  thread: ThreadRef;
  /** The order it belongs to (a task's own order for a task steer). */
  workstreamId: WorkstreamId;
};

/** Who sent a steer. */
export type SteerBy = {
  keyName: string;
  kind: "human";
} | {
  kind: "lead";
} | {
  kind: "agent";
  messageId?: AgentMessageId;
  taskId: TaskId;
};

/** Fields `HubEvent.data` carries on `steer.*` events. */
export type SteerEventData = {
  by?: SteerBy;
  excerpt?: string;
  /** Held for the task's next run, not yet sent. */
  held?: boolean;
  how?: DeliveredHow;
  mode?: SteerMode;
  /** steer.failed: why. */
  reason?: string;
  stage: SteerStage;
  steerId: SteerId;
  taskId?: TaskId;
  /** steer.queued: the first 120 characters, the mode and who sent it. */
  text?: string;
  workstreamId: WorkstreamId;
};

export type SteerId = string;

/** How a steer reaches a running agent. */
export type SteerMode = "queue" | "now";

export type SteerSendInput = {
  /** The questionId from ask_lead when answering that question. Omit for an ordinary message. */
  answerTo?: string;
  attachments?: AttachmentId[];
  clientRequestId: string;
  mode?: SteerMode;
  refs?: IntakeRef[];
  target: SteerTarget;
  text: string;
};

/** One steer and its receipt. */
export type SteerSendOutput = {
  /** Acknowledged: the agent's reply, first 200 characters. */
  ackExcerpt?: string;
  ackedAt?: Timestamp;
  by: SteerBy;
  deliveredAt?: Timestamp;
  /**
   * Plain words on the stage: "waiting for lab-b (until 14:30)", "held: usage resets 14:00", the failure, or
   * "sent (node older than 0.9)" when the node cannot report receipts.
   */
  detail?: string;
  /** Held for the task's next run (it isn't running), until that run carries it. */
  held?: boolean;
  how?: DeliveredHow;
  id: SteerId;
  mode: SteerMode;
  next?: string;
  queuedAt: Timestamp;
  /** The node run id it was sent as; also the user message id in the thread. */
  runId: string;
  /** The first model request that carried it. */
  seenAt?: Timestamp;
  stage: SteerStage;
  /** `how = stopped`: one line on the step it stopped. */
  stoppedTool?: string;
  target: SteerTarget;
  text: string;
  thread: ThreadRef;
  truncated?: boolean;
  /** The order it belongs to (a task's own order for a task steer). */
  workstreamId: WorkstreamId;
};

export type SteerStage = "failed" | "queued" | "delivered" | "acknowledged" | "unacknowledged" | "withdrawn" | "expired";

/** Who a steer is for: an order's lead, or one task (writer, reviewer, …). */
export type SteerTarget = {
  workstreamId: WorkstreamId;
} | {
  taskId: TaskId;
};

export type SteerWithdrawInput = {
  steerId: SteerId;
};

/** One steer and its receipt. */
export type SteerWithdrawOutput = {
  /** Acknowledged: the agent's reply, first 200 characters. */
  ackExcerpt?: string;
  ackedAt?: Timestamp;
  by: SteerBy;
  deliveredAt?: Timestamp;
  /**
   * Plain words on the stage: "waiting for lab-b (until 14:30)", "held: usage resets 14:00", the failure, or
   * "sent (node older than 0.9)" when the node cannot report receipts.
   */
  detail?: string;
  /** Held for the task's next run (it isn't running), until that run carries it. */
  held?: boolean;
  how?: DeliveredHow;
  id: SteerId;
  mode: SteerMode;
  next?: string;
  queuedAt: Timestamp;
  /** The node run id it was sent as; also the user message id in the thread. */
  runId: string;
  /** The first model request that carried it. */
  seenAt?: Timestamp;
  stage: SteerStage;
  /** `how = stopped`: one line on the step it stopped. */
  stoppedTool?: string;
  target: SteerTarget;
  text: string;
  thread: ThreadRef;
  truncated?: boolean;
  /** The order it belongs to (a task's own order for a task steer). */
  workstreamId: WorkstreamId;
};

/**
 * The element a step acted on: the one under its click, or the one focused when it typed. The node reads it over
 * its own connection just before the driver's input reaches the page.
 */
export type StepTarget = {
  /** Chrome's id for its DOM node (`backendNodeId`), stable for the page's life. */
  backendNodeId?: number;
  /** Where it was on screen, in the video frame's pixels (1280×800, the live view's too). */
  frameBox?: FrameBox;
  /** The ref the agent named it by in its command (`@e3`), when it used one. */
  ref?: string;
  /** A CSS selector for it in the page as it was: from the nearest ancestor with an id, by tag and position. */
  selector: string;
};

/** Rows of plain-text cells, one per column. */
export type TableBlock = {
  columns: string[];
  rows: string[][];
  title?: string;
};

export type TailAction = {
  action: ActionItem;
  at: Timestamp;
};

export type TailItem = TailMessage & {
  kind: "message";
} | TailAction & {
  kind: "action";
};

export type TailKind = "message" | "action";

export type TailMessage = {
  at: Timestamp;
  role: TailRole;
  text: string;
};

export type TailRole = "user" | "assistant" | "system";

export type Task = {
  /** The recorded execution, when known on task_get. Not the current profile. */
  model?: string;
  modelName?: string;
  effort?: string;
  /** 1 for the first launch. */
  attempt: number;
  /**
   * Where its worktree's branch started, as the node reported at launch; write tasks only, absent before a launch
   * or from an older node.
   */
  base?: WorktreeBase;
  /** `fleetd/<taskId>-<slug>`; write tasks only. */
  branch?: string;
  createdAt: Timestamp;
  endedAt?: Timestamp;
  /**
   * A writer's helper: a read task on Haiku its writer started with `start_helper`, whose answer goes to that
   * writer as a message, not to the lead.
   */
  helperOf?: TaskId;
  kind: TaskKind;
  /** M4: its thread hit a usage limit; the task is idle until fleetd sends "continue" at `resumeAt`. */
  parked?: UsageParked;
  /** The files the lead said a writer will change (`spawn_agent` `paths`), matched against later work. */
  paths?: string[];
  placement?: "hosted" | "own";
  size?: "2/4" | "4/8" | "8/16";
  fresh?: boolean;
  /** The PR a review task reviews. Required at spawn for review; absent on older rows (hub-spawned judges). */
  pr?: string;
  /**
   * The threads it ran in before `threadRef`, oldest first: fleetd restarted it fresh (its context filled up, or its
   * thread could not resume), on the same branch and worktree.
   */
  previousThreads?: ThreadRef[];
  preferredProfile?: ProfileName;
  /**
   * The profile's name, resolved at spawn: the spawn's, else the hub's default. It keeps the name it ran on through
   * a rename. Rows stored with a model and effort read as `high` (the hub migrates its own).
   */
  profile?: ProfileName;
  projectRef: ProjectRef;
  prompt: string;
  /** A review task spawned with `--qa`. */
  qa?: boolean;
  /** Why it is queued, e.g. "fleet cap: 40 of 40 running". */
  queuedReason?: string;
  /**
   * A review task that tries its order's user steps on the PR's own app, on a Linux desktop, without seeing the code
   * (the merge train's check on screens): the commands of its repo's `.fleetd/screen-check.json`.
   */
  screens?: TaskScreens;
  /** Set once a run of it died (its node stopped, its process was killed, a stall) and fleetd resumed it or will. */
  recovery?: TaskRecovery;
  /** The project's repo it works in; absent for the project's own directory, and on rows an older hub stored. */
  repoId?: RepoId;
  result?: TaskResult;
  /**
   * A routine job (a rebase, a conflict fix, a repeat review, PR text) its bot's cheap-helpers switch started on
   * Sonnet: a failed run there restarts it once on the bot's Agents pick.
   */
  routine?: boolean;
  startedAt?: Timestamp;
  state: TaskState;
  taskId: TaskId;
  threadRef?: ThreadRef;
  title: string;
  workstreamId: WorkstreamId;
  worktreePath?: string;
};

/** How a check on screens starts its app (`Task.screens`), each a command run in its worktree on the PR's head. */
export type TaskScreens = {
  /** Run on its agent's Linux desktop when the agent opens it: it builds what is left to build and opens the app. */
  start: string;
  /** Run before its agent starts, beside its repo's setup commands. */
  build?: string;
};

/** One commit of a writer's branch. */
export type TaskCommit = {
  /** Its short sha. */
  sha: string;
  subject: string;
};

/** A project's tasks by state, all time. */
export type TaskCounts = {
  cancelled: number;
  done: number;
  failed: number;
  idle: number;
  queued: number;
  running: number;
};

/** Fields `HubEvent.data` carries on `task.*` events. */
export type TaskEventData = {
  /** On `task.started` for a new worktree: where its branch started. */
  base?: WorktreeBase;
  branch?: string;
  /** When the task was spawned: a `task.started` for a task spawned before a turn is not that turn's start. */
  createdAt?: Timestamp;
  queuedReason?: string;
  taskId: TaskId;
  workstreamId?: WorkstreamId;
};

/** One file a writer changed, with its lines added and removed (0 and 0 for a binary file). */
export type TaskFile = {
  additions: number;
  deletions: number;
  /** Repo-relative; the new path of a rename. */
  path: string;
};

export type TaskGetInput = {
  taskId: TaskId;
};

export type TaskGetOutput = {
  next?: string;
  task: Task;
  truncated?: boolean;
};

export type TaskId = string;

export type TaskStopInput = {
  taskId: TaskId;
};

/** The task, stopped: cancelled, its slot free. */
export type TaskStopOutput = {
  next?: string;
  task: Task;
};

/** Every task gets its own worktree: a writer on its own branch, a reader or reviewer detached. */
export type TaskKind = "write" | "read" | "review";

/** A task fleetd resumes on its own after its run died: in the same thread and worktree, with a note to continue. */
export type TaskRecovery = {
  /**
   * Automatic recoveries used of `max`; a resumed run that died again before doing anything counts twice. A node
   * going away never counts here.
   */
  count: number;
  /** How its last run ended. */
  lastCause: RunEnd;
  /** The same, in plain words: "the node on devbox stopped", "the agent was killed by signal 9". */
  lastCauseText: string;
  max: number;
  /** How it goes on. */
  mode?: RecoveryMode;
  /** When the resume goes out; absent once it has. */
  nextAt?: Timestamp;
  /**
   * Resumes after its node went away (stopped, upgraded, crashed, powered off): not the task's doing, so outside
   * `count`, with a high ceiling of its own only so a node that keeps dying can't loop it forever.
   */
  nodeLost?: number;
  /**
   * When it was first parked on an overloaded provider, this spell: such waits use none of `count`, and its lead is
   * told once it has waited long.
   */
  parkedSince?: Timestamp;
  /** Its lead was told it has been parked long, this spell. */
  parkedTold?: boolean;
  /** When the last resume went out. */
  resumedAt?: Timestamp;
  /**
   * What tells one death from another (its cause, exit and last tool); the same one twice is not resumed again.
   * Cleared when the lead continues the task itself.
   */
  signature?: string;
  /** Deaths in a row with this signature, the latest one included. */
  streak: number;
};

export type TaskResult = {
  at: Timestamp;
  branch?: string;
  /**
   * A writer's own commits on its branch, newest first (at most 20), read from its worktree once it ended; absent
   * for readers and reviews, when it made none, and when the workspace couldn't read them.
   */
  commits?: TaskCommit[];
  /**
   * Why its last run ended (the node stopped, the agent exited, a limit, context full, …); absent on results an
   * older hub recorded, and when it never ran.
   */
  endCause?: RunEnd;
  /**
   * The files a writer changed, from where its branch started to its worktree as it ended (uncommitted changes
   * included), read once it ended; absent as `commits` is.
   */
  files?: TaskFile[];
  /**
   * Its report's bubbles, as a lead message's `parts` (offsets into `tail`), when the report holds a block that
   * shows (a file it put in the chat with `chat_file`, its name, type and size filled in); absent when it holds none.
   */
  parts?: ChatPart[];
  prUrl?: string;
  status: TaskResultStatus;
  /** The latest assistant message, trimmed to its last 2000 characters. */
  tail: string;
};

export type TaskResultStatus = "done" | "failed" | "cancelled";

export type TaskState = "queued" | "running" | "idle" | "done" | "failed" | "cancelled";

export type TasksListInput = {
  limit?: number;
  projectRef?: ProjectRef;
  state?: TaskState;
};

export type TasksListOutput = {
  next?: string;
  /** Newest first. */
  tasks: Task[];
  truncated?: boolean;
};

export type ThreadCounts = {
  failed: number;
  idle: number;
  running: number;
  waiting: number;
};

export type ThreadError = {
  class: string;
  message: string;
  /** The model the failure names, when the runner read one off it (a gateway with no account for it). */
  model?: string;
};

/** Fields `HubEvent.data` may carry on `thread.*` events, alongside whatever else the hub adds. */
export type ThreadEventData = {
  /**
   * Why the run ended: on `thread.completed`, `.failed`, `.interrupted` and `.usage_limited` from a node that
   * records it.
   */
  endCause?: RunEnd;
  /** The run ended while the hub was down and this event was emitted on its return. */
  late?: boolean;
  reason?: ThreadEventReason;
  runId?: string;
};

export type ThreadEventReason = "stalled" | "usage_limit" | "interrupted";

export type ThreadId = string;

/** `thread.orphaned`. */
export type ThreadOrphanedData = {
  /** When the hub first saw it without an owner. */
  since: Timestamp;
  /** The session's title on its node. */
  title: string;
};

export type ThreadRef = {
  machineId: MachineId;
  threadId: ThreadId;
};

export type ThreadStatus = "running" | "waiting" | "idle" | "completed" | "failed" | "interrupted" | "cancelled";

export type ThreadSummary = {
  asOf: Timestamp;
  /** Its computer is off with no start under way (a hosted session); the next run starts it first. Absent: awake. */
  asleep?: boolean;
  /** Until when a command its agent runs in the background may still wake it with its exit, till the agent is told it exited; absent with none, and from older nodes. */
  backgroundUntil?: Timestamp;
  /** As reported by the runner; not narrowed to Effort because it may report other levels. */
  effort?: string;
  /** Why its latest run ended; absent while it runs and from older nodes. */
  endCause?: RunEnd;
  /** First line of the latest visible assistant text. */
  headline: string;
  lastError?: ThreadError;
  lastProgressAt: Timestamp;
  latestMessageTail: string;
  machineId: MachineId;
  model?: string;
  projectId: ProjectId;
  stale: boolean;
  status: ThreadStatus;
  threadId: ThreadId;
  title: string;
  usageLimitResetAt?: Timestamp;
  /** Until when a Monitor its agent armed may still wake it after its turn ends; absent when none is armed, and from older nodes. */
  watchingUntil?: Timestamp;
  /** What those Monitors watch: each one's description; absent with watchingUntil, and from older nodes. */
  watching?: string[];
};

export type ThreadTailInput = {
  kinds?: TailKind[];
  machineId: MachineId;
  n?: number;
  threadId: ThreadId;
};

export type ThreadTailOutput = {
  /** Newest first. */
  items: TailItem[];
  next?: string;
  thread: ThreadSummary;
  truncated?: boolean;
};

export type ThreadWindowInput = {
  after?: number;
  before?: number;
  /** A span's `itemId`. */
  itemId: string;
  machineId: MachineId;
  threadId: ThreadId;
};

export type ThreadWindowOutput = {
  /** The index of `itemId` in `items`; absent when the node no longer has it. */
  focus?: number;
  items: TailItem[];
  next?: string;
  truncated?: boolean;
};

/** Share of merged work through fleetd, by count. */
export type ThroughFleetdTile = {
  lines: RouteLines[];
  /** `train` + `fleetd_by_hand` over all landed changes. */
  madeByFleetdPct?: number;
  n: number;
  /** `train` over all landed changes; absent when there are none. */
  pct?: number;
  previousPct?: number;
  spark: SparkPoint[];
};

export type TimeBreakdownInput = {
  compare?: Period;
  filters?: TimeFilters;
  scope: TimeScope;
  since: Timestamp;
  until?: Timestamp;
};

export type TimeBreakdownOutput = {
  agentMs: number;
  byCategory: CategoryTotal[];
  /** Most agent time first; absent when no task or lead span is in the period. */
  byProfile?: ProfileTotal[];
  ciChecks: CiCheckStat[];
  compare?: PeriodBreakdown;
  coverage: Coverage;
  /** Order scope only. */
  criticalPath?: CriticalPath;
  humanWait: HumanWait;
  next?: string;
  repeated: RepeatStat[];
  retentionDays: number;
  /** The hub's span tables on disk. */
  storedBytes: number;
  topCommands: CommandStat[];
  truncated?: boolean;
  wallMs: number;
};

export type TimeFilters = {
  machineId?: MachineId;
  projectRef?: ProjectRef;
  role?: AgentRole;
};

export type TimeInsightsInput = {
  compare?: Period;
  filters?: TimeFilters;
  scope: TimeScope;
  since: Timestamp;
  until?: Timestamp;
};

export type TimeInsightsOutput = {
  insights: Insight[];
  next?: string;
  /** The role the findings were narrowed to; absent without one, and from services that can't narrow them. */
  role?: AgentRole;
  truncated?: boolean;
};

/** What the numbers cover. */
export type TimeScope = {
  kind: "fleet";
} | {
  kind: "machine";
  machineId: MachineId;
} | {
  kind: "project";
  projectRef: ProjectRef;
} | {
  kind: "lead";
  projectRef: ProjectRef;
} | {
  kind: "order";
  workstreamId: WorkstreamId;
} | {
  kind: "task";
  taskId: TaskId;
} | {
  kind: "thread";
  machineId: MachineId;
  threadId: ThreadId;
};

export type TimeSpansInput = {
  afterId?: number;
  /** Only the runs of this CI check, by its exact name. */
  check?: string;
  filters?: TimeFilters;
  /** Only these spans, as a finding or a path names them; `rule` is then not needed. */
  ids?: number[];
  kinds?: SpanKind[];
  /** Only spans with exactly this label; with `rule: "slow_commands"`, every run of that command. */
  label?: string;
  limit?: number;
  rule?: InsightRule;
  scope: TimeScope;
  since: Timestamp;
  until?: Timestamp;
};

export type TimeSpansOutput = {
  coverage: Coverage;
  next?: string;
  /** Absent when there are no more. */
  nextAfterId?: number;
  /** The role the spans were narrowed to; absent without one, and from services that can't narrow them. */
  role?: AgentRole;
  spans: Span[];
  truncated?: boolean;
};

export type TimeZone = string;

export type Timestamp = string;

/** A call an app made and waited on for a section: its tool, its time, and its request id. */
export type TimingCall = {
  ms: number;
  /** The call's request id, as the app sent it with the call (`rid`). */
  rid?: string;
  tool: string;
};

/** How many calls or sections of one name were timed since `since`, how many took the budget or more, and the worst. */
export type TimingCount = {
  count: number;
  name: string;
  slow: number;
  what: TimingWhat;
  worstMs: number;
};

/** One kind of step a slow call waited on, by name (a computer's operation, a gh subcommand): its share and how many. */
export type TimingStep = {
  count: number;
  kind: TimingStepKind;
  ms: number;
  /** The step's name, never a value: `read project_worktrees`, `gh api`, `transaction`. */
  what: string;
};

/**
 * What a slow call waited on: the workspace's database (`db`), a free connection to it (`dbQueue`, fleetd's cloud), a
 * computer's fleetd (`node`), GitHub (`github`), git (`git`).
 */
export type TimingStepKind = "db" | "dbQueue" | "node" | "github" | "git";

/** Where a call's time went, in ms: each part's own share, overlapping parts counted once. */
export type TimingWaits = {
  db?: number;
  dbQueue?: number;
  git?: number;
  github?: number;
  node?: number;
  /** None of those: the workspace's own work, and its turn to do it. */
  other: number;
};

/** What was timed: a call an app made, or a section of an app's screen from open until its data showed. */
export type TimingWhat = "call" | "section";

/** One section an app showed: how long from its open until its data showed, and the calls it waited for. */
export type SectionTiming = {
  /** The calls it waited for, slowest first. */
  calls?: TimingCall[];
  ms: number;
  /** The screen's and the section's names, dotted: `settings.bot.repos`. */
  name: string;
};

/** A call or section that took the budget or more, kept with what it waited on. */
export type SlowTiming = {
  at: Timestamp;
  /** A section's: the calls it waited for, slowest first. */
  calls?: TimingCall[];
  ms: number;
  /** The tool's name, or the section's. */
  name: string;
  /** A call's request id: the workspace's log line for it names it too. */
  rid?: string;
  /** A call's: its slowest steps. */
  steps?: TimingStep[];
  /** A call's: where its time went. */
  waits?: TimingWaits;
  what: TimingWhat;
};

export type TimingsGetInput = {
  /** How many slow ones at most (default 20). */
  limit?: number;
  /** Only calls, or only sections. */
  what?: TimingWhat;
};

export type TimingsGetOutput = {
  /** A call or section this slow or slower is kept with what it waited on. */
  budgetMs: number;
  /** Each name timed, the one with the most slow ones first; at most 50. */
  counts: TimingCount[];
  next?: string;
  /** When the workspace started timing: it keeps them until it restarts. */
  since: Timestamp;
  /** The slow ones kept, the slowest first. */
  slowest: SlowTiming[];
};

export type TimingsReportInput = {
  sections: SectionTiming[];
};

export type TimingsReportOutput = {
  /** How many were slow enough to keep. */
  kept: number;
};

export type TodoItem = {
  /** Unique in its project, never reused. */
  id: number;
  link?: TodoLink;
  /** The person who last ticked or changed it, on an older hub; absent when the lead did. */
  person?: PersonRef;
  state: TodoState;
  text: string;
  updatedAt: Timestamp;
};

/** What an item is about, any of: its PR, the agent on it (its task), its workstream. */
export type TodoLink = {
  pr?: GitPrUrl;
  taskId?: TaskId;
  workstreamId?: WorkstreamId;
};

export type TodoState = "todo" | "doing" | "done";

/** Summed over the lane's runs. `live`: the running run's usage is streaming in (else it updates at each run's end). */
export type Tokens = {
  cacheRead: number;
  input: number;
  live: boolean;
  output: number;
};

/** What an asking tool would do, for the card's heading and its urgency. */
export type ToolAction = "send" | "write" | "delete" | "share" | "spend" | "confirm";

/**
 * An approval raised by a session's tool permission prompt instead of a gated command: answering it answers the prompt
 * on the project's node. Its machine is the request's project's.
 */
export type ToolPermission = {
  /**
   * A project's approval checker judged it before it reached the person (W239): why it asks them, or why it refused
   * it. A blocked prompt was already refused on its node; approving it anyway lets the project run exactly this input
   * once, when it asks again.
   */
  checker?: CheckerNote;
  /**
   * The tool's input exactly as the session asked (at most 64 KiB of JSON): approved, the tool runs with exactly
   * this. Absent when the node didn't send it; the tool then runs with what the session asked.
   */
  input?: unknown;
  /**
   * An integration's asking tool (`hub/integrations`): exactly who it reaches and what it says, or what it changes,
   * read from the input it runs with once approved. Boxed: it is large beside the prompt's other fields.
   */
  preview?: ToolPreview;
  requestId: string;
  /** A lead's `confirm_step`: its screenshot of the page, the project's, for the card. */
  screenshot?: AttachmentId;
  /**
   * A project's first fetch or browser visit to this site (its host, such as `example.com`): approved, the project may
   * fetch and open it without asking from then on, until a person revokes it (`project_site_revoke`).
   */
  site?: string;
  /** The command, the path, or the tool's own description. */
  summary: string;
  threadId: ThreadId;
  toolName: string;
};

/** The hub's policy for one tool. */
export type ToolPolicy = "read" | "ask" | "blocked";

/** A thing an asking tool's input names by its id alone, looked up beside it: a mail thread, a draft, an event or a file. */
export type ToolAbout = {
  /** When an event ends as it stands: a local time in `timezone`, or a day. */
  end?: string;
  /** A folder, not a file. */
  folder?: boolean;
  /** Who wrote the mail a reply answers. */
  from?: string;
  /** An event's guests as it stands, by address; empty when it lists none. Absent: the answer doesn't say who they are. */
  guests?: string[];
  /** Where an event is as it stands. */
  location?: string;
  /** The event has guests beside `guests`. */
  moreGuests?: boolean;
  /** When an event starts as it stands: a local time in `timezone`, or a day. */
  start?: string;
  /** What a saved draft says, as plain text. */
  text?: string;
  /** The clock `start` and `end` are read on: the change's own, else the event's. */
  timezone?: string;
  /** The thread's, the draft's or the event's own name, empty when it has none, or the file's. */
  title: string;
  /** Everyone a saved draft goes to, copies included. */
  to?: string[];
};

/**
 * What an approval card shows for an asking tool: what it does and everything it gets. The input is the exact one
 * the tool runs with once approved; nothing is a summary the agent wrote.
 */
export type ToolPreview = {
  /** What the input names by its id alone, as the connection has it. Absent: not looked up in time, or nothing found. */
  about?: ToolAbout;
  /** The address the call is made as, for a connection that is one person's account (Google). Approved, it runs on that
   * account alone. */
  account?: string;
  action: ToolAction;
  /** Everything the tool gets, as JSON. */
  input: string;
  /**
   * Who makes the call, for one of fleetd's own fixed tools on a connection this bot has: the server's `provider`. Absent
   * for any other connection, whatever its name.
   */
  provider?: string;
  /** The configured server's name, as claude prefixes its tools (`mcp__<server>__<tool>`). */
  server: McpServerName;
  /** What it does, as a verb phrase the app puts after "<the project> wants to": "Use create_page on docs". */
  title: string;
  tool: McpToolName;
};

/**
 * The merge train's events: `change.queued`, `change.ready`, `change.needs_rebase`, `change.ci_failed`,
 * `change.refused`, `pr.merged`, `pr.merged_outside`. Which fields each carries is in
 * `HubEventType`'s docs.
 */
export type TrainEventData = {
  /** pr.merged: who pressed Merge on it in the app, for whom the train merged it. */
  askedBy?: PersonRef;
  /** pr.merged_outside: who opened and who merged it, by the git host's account type. */
  authorKind?: ActorKind;
  /** pr.merged, pr.merged_outside: the branch it merged into. */
  base?: string;
  /** pr.merged: the train's batch PR it landed in. */
  batchPr?: number;
  /** pr.merged: a person merged it on GitHub, not the train; `mergedBy` and `mergedByKind` say who. */
  byHand?: boolean;
  changeId?: ChangeId;
  /** change.ci_failed: the failing check names. */
  checks?: string[];
  /** pr.merged on a repo with no CI: what fleetd checked instead. */
  ci?: string;
  fix?: string;
  /** pr.merged_outside: the PR's head branch and when it was opened. */
  head?: string;
  logUrl?: string;
  /** pr.merged, pr.merged_outside: when it landed on the git host. */
  mergedAt?: Timestamp;
  /** pr.merged_outside: the merger's login on the git host, so a merge by the person's own account is their touch. */
  mergedBy?: string;
  mergedByKind?: ActorKind;
  mergedSha?: string;
  prCreatedAt?: Timestamp;
  prNumber?: number;
  prUrl?: string;
  reason?: string;
  repo?: GitRepo;
  /** pr.merged: the writer task whose PR it was, when a task wrote it. */
  taskId?: TaskId;
  workstreamId?: WorkstreamId;
};

/** One repo's merge train, resolved for the strip: head first, then the queue in order, then today's merges. */
export type TrainLive = {
  chips: PrChip[];
  /** Merged since 00:00 UTC. */
  mergedToday: number;
  repo: GitRepo;
};

/** One serial train per repo. */
export type TrainState = {
  /** The Change being rebased, checked or merged now. */
  head?: ChangeId;
  /** Waiting Changes in train order. */
  queue: ChangeId[];
  repo: GitRepo;
};

/** The hub, or one machine's node or Claude Code, in an update. */
export type UpdatePart = {
  /** A node waiting for its agents: how many are still mid-step (none started since it began waiting). */
  agents?: number;
  /** The version it ran when the update started. */
  from: string;
  /** A node waiting for its agents or what else runs on it: when it installs regardless. */
  installsBy?: Timestamp;
  /** A node's machine. */
  machineId?: MachineId;
  /** One plain sentence: what happened, or why not, with what to do. */
  message?: string;
  /** For a person: "the hub", or the machine's name. */
  name: string;
  part: UpdatePartKind;
  /** Where it failed or was put back. */
  stage?: UpdateStage;
  state: UpdateState;
  /** The version it goes to when not the run's `to`: Claude Code's, the one the new fleetd was tested with. */
  to?: string;
};

export type KnownUpdatePartKind = "hub" | "node" | "claude";
/** KnownUpdatePartKind, or a value from a newer hub. */
export type UpdatePartKind = KnownUpdatePartKind | (string & {});

/** One hub update, from its start to the last node's result. */
export type UpdateRun = {
  /** Started by itself (automatic updates), not by a person. Absent otherwise. */
  auto?: boolean;
  channel: HubChannel;
  /** Set once every part has its result. */
  finishedAt?: Timestamp;
  id: string;
  /** Update now: its nodes don't wait for what runs on them. Absent otherwise. */
  now?: boolean;
  /** The hub first, then per machine, by name, its node and its Claude Code. */
  parts: UpdatePart[];
  startedAt: Timestamp;
  /** The build it updates to: the channel's newest fleetd. Absent until the hub read the channel. */
  to?: string;
};

/** How the hub updates: `<hub home>/update/settings.json`. */
export type UpdateSettings = {
  /** Updates install by themselves as soon as a build is ready, at most one in 10 minutes. */
  auto: boolean;
  /** How long a node waits at most for what its restart would cut off, in minutes. */
  drainMinutes: number;
  /** Which builds the hub takes, Fast by default. Absent from a hub before update speeds. */
  speed?: UpdateSpeed;
};

/**
 * Update speed: `fast` takes each build once its staged rollout reaches the hub, within hours of it passing fleetd's
 * own checks; `steady` only builds that have been out 2 days and were never halted. Replaces the edge/stable channel.
 */
export type KnownUpdateSpeed = "fast" | "steady";
/** KnownUpdateSpeed, or a value from a newer hub. */
export type UpdateSpeed = KnownUpdateSpeed | (string & {});

export type KnownUpdateStage = "download" | "checksum" | "install" | "restart" | "health";
/** KnownUpdateStage, or a value from a newer hub. */
export type UpdateStage = KnownUpdateStage | (string & {});

export type KnownUpdateState = "waiting" | "downloading" | "restarting" | "done" | "current" | "failed" | "rolled_back" | "skipped";
/** KnownUpdateState, or a value from a newer hub. */
export type UpdateState = KnownUpdateState | (string & {});

export type UploadId = string;

/**
 * One Claude account's usage on a machine (teams step 8): a limit on it pauses only the work on it, never the
 * machine's own login or another account's.
 */
export type UsageAccount = {
  account: ClaudeAccount;
  breaker: UsageBreaker;
  parked: ParkedCounts;
};

/**
 * Open: no new turns start on the login (the machine's own, or one account's there) until `until`, or (no reset named) a check or another turn on the
 * login succeeds, or usage_resume.
 */
export type UsageBreaker = {
  /** No reset named: when fleetd next sends one parked thread "continue" to see whether the login has capacity. */
  checkAt?: Timestamp;
  class?: UsageClass;
  /** The plain notice, as the usage.breaker event said it. */
  message?: string;
  /** A proxy in front of the login decided the limit. */
  proxy?: boolean;
  since?: Timestamp;
  state: BreakerState;
  /** Not a limit that resets: the login was refused for something only a person can end. */
  stop?: ModelStop;
  /** The reset the limits named. Absent while open: `check_at`, else until usage_resume (pool_exhausted). */
  until?: Timestamp;
};

/**
 * What stopped a turn. `usage_limit`: the plan's usage limit or a proxy's quota cooldown. `rate_limit`: a 429, or a
 * proxy resting its credentials after one.
 * `pool_exhausted`: the user's proxy has no account for the model; it waits for usage_resume.
 */
export type UsageClass = "usage_limit" | "rate_limit" | "pool_exhausted";

/** Fields `HubEvent.data` carries on usage.key_fallback: whose plan hit its limit, on which provider, and the line Usage
 * shows. */
export type KeyFallbackData = {
  personId: PersonId;
  /** `claude`, `google`, `openai` or `xai`. */
  provider: string;
  /** "Ran on the workspace key: Bob's Claude plan hit its limit." */
  text: string;
  /** `signed_out`: the person's own sign-in was removed under running work; absent: their plan hit its limit. */
  why?: "signed_out";
};

/** Fields `HubEvent.data` carries on usage.breaker and usage.resumed. */
export type UsageEventData = {
  /** The Claude account the pause or resume is about; absent: the machine's own login. */
  account?: ClaudeAccount;
  /** usage.resumed: the breaker was open and is now closed. */
  breakerCleared?: boolean;
  /**
   * usage.resumed: "reset", "check" (fleetd tried one parked thread, or the one it tried completed a turn),
   * "unchecked" (nothing was left parked to try, so the pause lifted for the next turn to try the login), "turn" (a
   * turn on the login succeeded), or who ran usage_resume.
   */
  by?: string;
  /**
   * usage.resumed: a check of an open breaker; the one thread listed is the one tried, and the breaker stays open
   * until its turn completes.
   */
  check?: boolean;
  /** usage.breaker: no reset named, so fleetd checks the login at this time. */
  checkAt?: Timestamp;
  class?: UsageClass;
  model?: string;
  parked?: ParkedCounts;
  /** usage.breaker: a proxy in front of the login decided the limit. */
  proxy?: boolean;
  /** usage.breaker: not a limit that resets: the login was refused for something only a person can end. */
  stop?: ModelStop;
  /** usage.resumed: the threads sent "continue", in the order they were sent. */
  threads?: UsageEventThread[];
  until?: Timestamp;
};

export type UsageEventThread = {
  kind: string;
  taskId?: string;
  threadId: string;
};

/**
 * A task or lead whose thread hit a limit; fleetd sends it one "continue" at `resume_at`, or at `check_at` to see
 * whether the login has capacity again, or (no reset named) as soon as another turn on the login succeeds.
 */
export type UsageParked = {
  /** A limit that named no reset: when fleetd next tries the thread, 1, 2, 5, 10 and then every 15 minutes. */
  checkAt?: Timestamp;
  class: UsageClass;
  /** A proxy in front of the login decided the limit (its credentials for the model are cooling down). */
  proxy?: boolean;
  /**
   * The reset the limit's message named. Absent when it named none (see `check_at`), and for pool_exhausted,
   * which resumes on usage_resume.
   */
  resumeAt?: Timestamp;
  since: Timestamp;
  /** Not a limit that resets: the login was refused for something only a person can end. */
  stop?: ModelStop;
};

export type UsageResumeInput = {
  machineId: MachineId;
};

export type UsageResumeOutput = {
  next?: string;
  /** Parked threads sent "continue". */
  resumed: number;
  status: UsageStatus;
  truncated?: boolean;
};

export type UsageStatus = {
  /** Each Claude account fleetd has seen work on here, with its own breaker and parked work. */
  accounts?: UsageAccount[];
  breaker: UsageBreaker;
  /** The latest thread.usage_limited, usage.breaker and usage.resumed events for the machine, oldest first. */
  lastEvents: HubEvent[];
  /** The machine's own login; `breaker` and `parked` are its. Work on a Claude account is in `accounts`. */
  login: LoginKind;
  machineId: MachineId;
  parked: ParkedCounts;
};

export type UsageStatusInput = {
  machineId?: MachineId;
};

export type UsageStatusOutput = {
  machines: UsageStatus[];
  next?: string;
  truncated?: boolean;
};

export type KnownVaultAuditAction =
  | "fill"
  | "fill_refused"
  | "reveal"
  | "create"
  | "update"
  | "delete"
  | "restore"
  | "share"
  | "unshare"
  | "kept_for_orders"
  | "for_every_agent"
  | "named_for_order"
  | "import"
  | "rotate"
  | "unlock"
  | "inject"
  | "deliver"
  | "purchase"
  | "adopt"
  | "move";
/** KnownVaultAuditAction, or a value from a newer hub. */
export type VaultAuditAction = KnownVaultAuditAction | (string & {});

/** An audit row's `data` column (`vault_audit.data`), the same JSON in both runtimes. Never a value. */
export type VaultAuditData = {
  /** Who did it in words: `human:<device>`, `system`, or the agent's session. */
  by?: string;
  /** How many, for an import or a rotation. */
  count?: number;
  /** `username`, `password`, `otp`, `address`, `card`, or the revealed fields. */
  fields?: string[];
  frame?: string;
  /** The machine hosting the browser, for a fill: the per-machine rate limit counts it. */
  host?: MachineId;
  kind?: VaultKind;
  /** The item's label when it was used. */
  label?: string;
  /** Why it was refused or failed, or what happened, in one line. */
  message?: string;
  /** The variable names a launch got, for `inject`. */
  names?: EnvVarName[];
  /** A card fill's purchase: `purchase_filled` closes its row by it. */
  purchaseId?: ChatRequestId;
  sessionId?: BrowserSessionId;
  /** The page's host and the frame's, for a fill. */
  site?: string;
  /** A share's projects, `<machine>/<project>`. */
  to?: string[];
  /** Whether a fill reached the page. */
  typed?: boolean;
  /** The path it came by, in a word: `fill_credential`, `purchase_fill`, `fill_address`, `env`, `sink`. */
  via?: string;
};

/** One row of the audit log, as `vault_audit` and `vault_get` list it. */
export type VaultAuditEntry = {
  action: VaultAuditAction;
  atMs: number;
  data: VaultAuditData;
  deviceId?: string;
  /**
   * Absent for a row of no single item (`item_id` "" in the table): a refused fill that named no usable item, an
   * unlock, a rotation, a launch's `inject` row listing `data.names`.
   */
  itemId?: VaultItemId;
  machineId?: MachineId;
  n: number;
  outcome: VaultAuditOutcome;
  personId?: PersonId;
  projectId?: ProjectId;
  taskId?: TaskId;
  threadId?: ThreadId;
  workstreamId?: WorkstreamId;
};

export type VaultAuditInput = {
  /** Rows before this one (its `n`), for the next page. */
  before?: number;
  itemId?: VaultItemId;
  /** At most; default 100. */
  limit?: number;
  machineId?: MachineId;
  projectId?: ProjectId;
};

export type VaultAuditOutcome = "ok" | "refused" | "failed" | "pending";

export type VaultAuditOutput = {
  /** Newest first. */
  entries: VaultAuditEntry[];
  /** More rows before the last one. */
  more: boolean;
  next?: string;
  truncated?: boolean;
};

/** `vault.changed`: an item was made, changed, deleted, restored or moved. Never a value; vault_list reads it. */
export type VaultChangedData = {
  itemId: VaultItemId;
  machineId?: MachineId;
  personId?: PersonId;
  projectId?: ProjectId;
  scope: VaultScope;
};

export type VaultDeleteInput = {
  itemId: VaultItemId;
  /** Gone for good now instead of the trash: only an item already in the trash. */
  purge?: boolean;
};

export type VaultDeleteOutput = {
  /** In the trash until 30 days later; absent once purged. */
  deletedMs?: number;
  itemId: VaultItemId;
  next?: string;
  truncated?: boolean;
};

/** What an env variable is delivered to besides the sessions' environment: a `request_secret` sink's file. */
export type VaultEnvSink = {
  /** An `env` sink's variable, when not the item's name. */
  envName?: EnvVarName;
  /** `env` (a line in an env file) or `file` (the whole file). */
  kind: SecretSinkKind;
  /** The sink's machine, then its absolute path there. */
  machineId: MachineId;
  path: string;
  /** The `request_secret` key it answered: `stripe.test_key`. */
  secretKey?: DecisionKey;
};

/**
 * What a fill's `sealed` opens to: `value` for a login's field, the address fields for an address; and the sites the
 * node checks the page against again.
 */
export type VaultFillPlain = {
  city?: string;
  country?: string;
  email?: string;
  line1?: string;
  line2?: string;
  name?: string;
  organization?: string;
  phone?: string;
  postalCode?: string;
  region?: string;
  sites: string[];
  value?: string;
};

export type VaultGetInput = {
  itemId: VaultItemId;
};

export type VaultGetOutput = {
  /** Its last 20 audit rows, newest first. */
  activity: VaultAuditEntry[];
  item: VaultItemSummary;
  next?: string;
  truncated?: boolean;
};

/** A 1Password item a person's token reads, for the import list: never a value. */
export type VaultImportCandidate = {
  /** Already in the vault, imported from it: that item. */
  imported?: VaultItemId;
  /** What it becomes in the vault. */
  kind: VaultKind;
  ref: OpItemReference;
  /** Its websites' hosts. */
  sites?: string[];
  title: string;
  vault: string;
};

/**
 * A chat message's import card (`ChatMessage.vaultImport`): a lead proposed importing these items; the person ticks
 * and taps Import (the `vault_import` tool with `proposalId`) or Dismiss. The only confirm in the vault.
 */
export type VaultImportCard = {
  answeredMs?: number;
  /** How many were imported, once answered. */
  imported?: number;
  items: VaultImportCardItem[];
  proposalId: VaultImportId;
  /** Always `hub`: imported items go in the team vault. */
  scope: VaultScope;
  state: VaultImportState;
  /** The lead's reason, one line. */
  why: string;
};

/** One item of an import card. */
export type VaultImportCardItem = {
  kind: VaultKind;
  ref: OpItemReference;
  site?: string;
  title: string;
};

/** One item it couldn't read, and why in words (the token masked). */
export type VaultImportError = {
  message: string;
  ref: OpItemReference;
};

export type VaultImportId = string;

export type VaultImportInput = {
  dismiss?: boolean;
  machineId?: MachineId;
  projectId?: ProjectId;
  proposalId?: VaultImportId;
  refs?: OpItemReference[];
  /**
   * Only an older app sends it, with machineId and projectId: refused with `vault_update_app`. Imports go in
   * the team vault.
   */
  scope?: VaultScope;
};

export type VaultImportOutput = {
  errors: VaultImportError[];
  items: VaultItemSummary[];
  next?: string;
  truncated?: boolean;
};

export type VaultImportSearchInput = {
  kinds?: VaultKind[];
  /** Where to search; default: the first machine online that holds the caller's token. */
  machineId?: MachineId;
  query: string;
};

export type VaultImportSearchOutput = {
  /** Why nothing could be searched, the token masked; absent when it worked. */
  error?: string;
  items: VaultImportCandidate[];
  next?: string;
  truncated?: boolean;
};

export type VaultImportState = "open" | "imported" | "dismissed";

/**
 * What an imported item holds, sealed to the hub (`vault_import_read`'s `sealed`): its title, sites and the fields of
 * its kind.
 */
export type VaultImportedFields = {
  address?: AddressSecret;
  card?: CardSecret;
  login?: LoginSecret;
  sites?: string[];
  title: string;
};

export type VaultItemId = string;

/** One item as a person's app lists it: metadata only, never a value (a plain variable's `value` aside). */
export type VaultItemSummary = {
  /** What the caller may do: change (edit, delete) and reveal. A team item: its creator or an admin. */
  canEdit: boolean;
  canReveal: boolean;
  createdMs: number;
  /** In the trash since; purged [`TRASH_DAYS`] later. */
  deletedMs?: number;
  /** kind env only. */
  envName?: EnvVarName;
  itemId: VaultItemId;
  kind: VaultKind;
  label: string;
  machineId?: MachineId;
  meta: VaultMeta;
  /** A team item's creator; a set-aside item's owner. */
  personId?: PersonId;
  projectId?: ProjectId;
  scope: VaultScope;
  /**
   * In a bot's list (`vault_list` with projectId): the bot doesn't get this variable, since that item gives the same
   * name there (its own, or a variable shared to it earlier).
   */
  shadowedBy?: VaultItemId;
  /** Who changed it last: `human:<device>`, or `system` for the migration. */
  updatedBy: string;
  updatedMs: number;
  /** A plain (not secret) variable's value, which lists show without a reveal. */
  value?: string;
  /** Bumped at each change of its value. */
  version: number;
  workstreamId?: WorkstreamId;
};

export type VaultKeyId = string;

/** Where the root key is kept (`~/.fleetd/vault/root.key`). */
export type VaultKeyMode = "file" | "keyring" | "passphrase";

export type KnownVaultKind = "login" | "card" | "address" | "env";
/** KnownVaultKind, or a value from a newer hub. */
export type VaultKind = KnownVaultKind | (string & {});

export type VaultListInput = {
  kind?: VaultKind;
  /** A project's variables and its orders': with projectId. Absent: the team vault and your items set aside. */
  machineId?: MachineId;
  projectId?: ProjectId;
  /** Only items whose label, site or variable name contains it. */
  query?: string;
  /** Only this scope's items; absent: every item the call lists. */
  scope?: VaultScope;
  /** The trash instead: items deleted in the last 30 days. */
  trash?: boolean;
  /** With projectId: the team vault's items too, as Payments' card picker lists them. */
  usable?: boolean;
};

export type VaultListOutput = {
  items: VaultItemSummary[];
  next?: string;
  truncated?: boolean;
};

/**
 * An item's readable metadata (`vault_items.meta`), worked out by the hub from the value. Each kind sets its own:
 * login `sites` and `fields`; card `brand`, `last4` and `billingAddress`; address `country` (and `sites`); env
 * `secret`, `fingerprint` (secret only), `bytes` and `sink`.
 */
export type VaultMeta = {
  /** A card's billing address: an address item. */
  billingAddress?: VaultItemId;
  brand?: CardBrand;
  /** A variable's value's size in bytes. */
  bytes?: number;
  /** An address's country, ISO 3166-1 alpha-2 when known: `DE`. */
  country?: string;
  /** A login's fields that hold a value. */
  fields?: LoginField[];
  /** A secret variable's fingerprint, the same as the node reports for it. */
  fingerprint?: SecretFingerprint;
  last4?: CardLast4;
  /**
   * A bot's secret variable kept for the orders that name it: the open orders that name it, [] while none does. Only
   * those orders' agents get it. Absent: every agent of its bots gets it.
   */
  orders?: WorkstreamId[];
  /** An env variable that is never shown in a list (it may be revealed). */
  secret?: boolean;
  sink?: VaultEnvSink;
  /** The hosts it fills on (that host or a subdomain; shared-hosting suffixes as whole hosts only). */
  sites?: ShopDomain[];
  source: VaultSource;
  /** An env variable of a bot: the other bots that get it too (`vault_share`, or Used by in the app). */
  usedBy?: VaultUsedBy;
};

export type VaultMigration = {
  /** Nothing is left to take in. */
  done: boolean;
  machines: VaultMigrationMachine[];
};

/** How the migration of one machine's variables and sinks into the vault stands. */
export type VaultMigrationMachine = {
  /** Taken in: plain variables from the hub's rows, secrets and sinks from the node. */
  adopted: number;
  machineId: MachineId;
  /** The node's value differed from the hub's record: the node's won, and the conflict is in the audit log. */
  mismatched: number;
  /** fleetd's own order variables (`GH_TOKEN` from the GitHub App), which stay on their own path. */
  skippedSystem: number;
  updatedMs: number;
  /** Still on the node: it's offline, or runs a node that can't adopt (`waitingFor`). */
  waiting: number;
  /** Why some wait, in words: "offline", "its node needs fleetd's Bun build". */
  waitingFor?: string;
};

/**
 * An item set aside at the upgrade, by its owner: a login, card or address into the team vault (no project),
 * a variable into a project as its variable.
 */
export type VaultMoveInput = {
  itemId: VaultItemId;
  /** A variable's project: with projectId. */
  machineId?: MachineId;
  projectId?: ProjectId;
};

export type VaultMoveOutput = {
  item: VaultItemSummary;
  next?: string;
  truncated?: boolean;
};

export type VaultRestoreInput = {
  itemId: VaultItemId;
};

export type VaultRestoreOutput = {
  item: VaultItemSummary;
  next?: string;
  truncated?: boolean;
};

export type VaultRevealInput = {
  /** The fields to reveal, as the kind names them: `password`, `number`, `value`. */
  fields: string[];
  itemId: VaultItemId;
  /** The app's one-time X25519 public key for this reveal. */
  replyKey: BoxPublicKey;
};

export type VaultRevealOutput = {
  next?: string;
  /** `crypto_box_seal(replyKey, utf8 JSON {field: value})`. */
  sealed: SealedSecret;
  truncated?: boolean;
};

export type VaultRotateInput = { [key: string]: unknown };

export type VaultRotateOutput = {
  keyId: VaultKeyId;
  next?: string;
  /** The items whose data keys it wrapped again. */
  rewrapped: number;
  truncated?: boolean;
};

export type VaultSaveInput = {
  /** kind card: an address item. */
  billingAddress?: VaultItemId;
  /** kind env: its name. */
  envName?: EnvVarName;
  itemId?: VaultItemId;
  kind?: VaultKind;
  label?: string;
  /** A variable's project. */
  machineId?: MachineId;
  projectId?: ProjectId;
  /**
   * A bot's secret variable: which of its agents get it. `all`: every agent. `orders`: only the agents of the orders
   * that name it (a lead names them, `vault_share`). Absent: unchanged, and every agent for a new one.
   */
  reach?: "all" | "orders";
  /**
   * A new variable's: `project` or `order`. A new login, card or address names none: it goes in the team
   * vault (`person` or `hub` there is an older app's, refused with `vault_update_app`).
   */
  scope?: VaultScope;
  /**
   * `crypto_box_seal(hubBoxKey, utf8 JSON of the kind's fields)`: LoginSecret, CardSecret, AddressSecret,
   * EnvSecret.
   */
  sealed?: SealedSecret;
  /** kind env: never shown in lists. Absent on a new variable: secret. */
  secret?: boolean;
  /** A login's or address's sites: hosts, a pasted URL cut to its host by the app. */
  sites?: ShopDomain[];
  /** A bot's variable: which other bots get it too; [] for its own bot only. Absent: unchanged. */
  usedBy?: VaultUsedBy;
  workstreamId?: WorkstreamId;
};

export type VaultSaveOutput = {
  item: VaultItemSummary;
  next?: string;
  truncated?: boolean;
};

/**
 * Where an item is, and so who lists, changes and reveals it, and which work uses it: `hub` the team vault (logins,
 * cards, addresses; everyone lists them, every project's work fills them, their creator or an admin changes them),
 * `project` and `order` variables, `person` an item set aside at the upgrade to one team vault (only its owner lists
 * it; nothing fills or delivers it until they move it with `vault_move` or delete it).
 */
export type VaultScope = "person" | "project" | "order" | "hub";

/**
 * The plain JSON inside the vault's sealed boxes, each by what it's for, so apps and both runtimes seal and open the
 * same shapes. Never sent as it is.
 */
export type VaultSealedShapes = {
  address: AddressSecret;
  card: CardSecret;
  env: EnvSecret;
  /** `vault_fill`'s answer. */
  fill: VaultFillPlain;
  /** `vault_import_read`'s items. */
  imported: VaultImportedFields;
  /** `vault_save` and `vault_reveal`, by kind; a purchase claim's `sealedCard` is a card. */
  login: LoginSecret;
};

/** Where an item came from. */
export type VaultSource = {
  kind: "typed";
} | {
  importedMs: number;
  kind: "1password";
  ref: OpItemReference;
} | {
  from: string;
  kind: "adopted";
};

export type VaultStatusInput = { [key: string]: unknown };

/** The vault's state, for the app and the doctor. */
export type VaultStatusOutput = {
  /**
   * The hub's box key (`~/.fleetd/hub/node-box-key.pem`'s public half): what an app seals `vault_save`'s fields and
   * `vault_unlock`'s passphrase to.
   */
  hubBoxKey: BoxPublicKey;
  /** The root key in use; absent while locked or missing. */
  keyId?: VaultKeyId;
  /** The key the items were sealed with is gone: they can't be opened until it's restored. */
  keyMissing: boolean;
  keyMode: VaultKeyMode;
  /** Passphrase mode after a start: fills fail until an owner or admin unlocks it; delivered env keeps working. */
  locked: boolean;
  migration: VaultMigration;
  next?: string;
  /** An owner saved the recovery code (`fleetd vault recovery-code`). */
  recoverySaved: boolean;
  truncated?: boolean;
};

export type VaultUnlockInput = {
  /** The passphrase, sealed to the hub's box key. */
  sealed: SealedSecret;
};

/** The vault's state, for the app and the doctor. */
export type VaultUnlockOutput = {
  /**
   * The hub's box key (`~/.fleetd/hub/node-box-key.pem`'s public half): what an app seals `vault_save`'s fields and
   * `vault_unlock`'s passphrase to.
   */
  hubBoxKey: BoxPublicKey;
  /** The root key in use; absent while locked or missing. */
  keyId?: VaultKeyId;
  /** The key the items were sealed with is gone: they can't be opened until it's restored. */
  keyMissing: boolean;
  keyMode: VaultKeyMode;
  /** Passphrase mode after a start: fills fail until an owner or admin unlocks it; delivered env keeps working. */
  locked: boolean;
  migration: VaultMigration;
  next?: string;
  /** An owner saved the recovery code (`fleetd vault recovery-code`). */
  recoverySaved: boolean;
  truncated?: boolean;
};

/** A bot's variable's other users: "all" bots of the workspace, or the bots it names. Absent: its own bot only. */
export type VaultUsedBy = "all" | ProjectRef[];

/** `vault.used`: an audit row was written. vault_audit reads it. */
export type VaultUsedData = {
  action: VaultAuditAction;
  itemId: VaultItemId;
  machineId?: MachineId;
  n: number;
  outcome: VaultAuditOutcome;
  projectId?: ProjectId;
};

export type Wake = {
  /** What to do with a firing missed while the hub was down. */
  catchUp: WakeCatchUp;
  /** keyId of the agent key that set it. */
  createdBy: string;
  lastFiredAt?: Timestamp;
  message: string;
  /** Absent once the wake is done or cancelled. */
  nextRunAt?: Timestamp;
  once: boolean;
  schedule: WakeSchedule;
  state: WakeState;
  target: WakeTarget;
  wakeId: string;
};

export type WakeAt = {
  at: Timestamp;
  tz: TimeZone;
};

export type WakeCancelInput = {
  wakeId: string;
};

export type WakeCancelOutput = {
  next?: string;
  ok: true;
  truncated?: boolean;
};

export type WakeCatchUp = "fire_once" | "skip";

/** Standard 5-field cron; the hub parses it. */
export type WakeCron = {
  cron: string;
  tz: TimeZone;
};

export type WakeEvery = {
  everySec: number;
};

export type WakeListInput = {
  machineId?: MachineId;
  state?: WakeState;
  threadId?: ThreadId;
};

export type WakeListOutput = {
  next?: string;
  truncated?: boolean;
  wakes: Wake[];
};

export type WakeSchedule = WakeAt & {
  kind: "at";
} | WakeEvery & {
  kind: "every";
} | WakeCron & {
  kind: "cron";
};

export type WakeSetInput = {
  catchUp?: WakeCatchUp;
  clientRequestId: string;
  message: string;
  once?: boolean;
  schedule: WakeSchedule;
  target: WakeTarget;
};

export type WakeSetOutput = {
  next?: string;
  nextRunAt: Timestamp;
  truncated?: boolean;
  wakeId: string;
};

export type WakeState = "active" | "done" | "cancelled";

export type WakeTarget = {
  machineId: MachineId;
  threadId: ThreadId;
};

/** A command, file edit or tool call. Secrets in its summary and output are replaced by `[secret]`. */
export type WorkAction = {
  action: ActionItem;
  at: Timestamp;
  id: string;
};

export type WorkClaimInput = {
  /** A human key only: claim it even though it is taken, with a link to what holds it. */
  anyway?: boolean;
  /** `git config user.email`, for knowing its pushes. */
  authorEmail?: string;
  /** The branch the work lands on. Absent: the project's, else that of a project on the repo, else "main". */
  base?: string;
  /** The branch the work is on. */
  branch?: string;
  /** What the branch has changed so far, against the base and uncommitted. */
  changed?: string[];
  headSha?: CommitSha;
  keys?: WorkKey[];
  /** Ids from a possible_duplicate answer that this work is not. */
  notDuplicateOf?: string[];
  /** Why not: needed with notDuplicateOf, and logged. */
  notDuplicateWhy?: string;
  /** Files or globs it will touch. */
  paths?: string[];
  projectRef?: ProjectRef;
  /**
   * The repo's origin remote, in any form: "git@github.com:acme/shop.git", "https://gitlab.example.com/g/shop",
   * "/srv/git/shop.git". Give it or projectRef.
   */
  repo?: string;
  /** One line: what the change does. */
  title: string;
};

export type WorkClaimOutput = {
  /** Claimed or renewed. */
  claim?: Claim;
  /** Work in flight it may repeat, strongest first. */
  matches: WorkMatch[];
  /** "claimed C7", "taken by T12 (an agent of devbox/shop): dark mode toggle". */
  message: string;
  next?: string;
  status: WorkClaimStatus;
  truncated?: boolean;
  /** No project is bound to the repo yet, so fleetd's agents' work on it may be missing from the matches. */
  warning?: string;
};

export type WorkClaimStatus = "claimed" | "renewed" | "taken" | "possible_duplicate" | "yours";

export type WorkDoneInput = {
  claimId: ClaimId;
  /** Landed: the commit on the base. */
  landing?: CommitSha;
  outcome: WorkDoneOutcome;
  reason?: string;
};

export type WorkDoneOutcome = "landed" | "dropped";

export type WorkDoneOutput = {
  claim: Claim;
  next?: string;
  truncated?: boolean;
};

/** `HubEvent.data` on `work.claimed` and `work.ended`. */
export type WorkEventData = {
  base: string;
  claimId: ClaimId;
  landing?: CommitSha;
  ownerKind: ClaimOwnerKind;
  projectRef?: ProjectRef;
  /** work.ended: why. */
  reason?: string;
  repoKey: RepoKey;
  state: ClaimState;
};

/** One piece of work in flight, from whichever source holds it. */
export type WorkItem = {
  changeId?: ChangeId;
  claimId?: ClaimId;
  /** A claim's: when it expires, or expired. */
  expiresAt?: Timestamp;
  /** "T12", "X4", "C7", "acme/shop#57". */
  id: string;
  keys: WorkKey[];
  kind: WorkItemKind;
  /** A claim's owner. */
  owner?: ClaimOwner;
  /** Declared and observed, deduplicated. */
  paths: string[];
  /** The project whose lead runs it; absent for a claim not tied to one, and for outside PRs. */
  projectRef?: ProjectRef;
  /** When it was made, or a claim last renewed. */
  since: Timestamp;
  /** Its source's own state: a task's ("running"), a Change's ("ci"), a claim's ("active", "expired"). */
  state: string;
  taskId?: TaskId;
  title: string;
};

export type WorkItemKind = "claim" | "task" | "change" | "pr";

/** An id someone chose on purpose; the same key on two pieces of work means the same work. */
export type WorkKey = {
  issue: string;
} | {
  pr: string;
} | {
  branch: string;
};

/**
 * `HubEvent.data` on `work.landed`: a commit that reached a watched base, however it got there, and the fleetd work
 * it was.
 */
export type WorkLandedData = {
  base: string;
  /** The Change it is, or merged. */
  changeId?: ChangeId;
  /** The claims it ended. */
  claimIds: ClaimId[];
  /** The branch it came from, when the merge message or the host names one. */
  headBranch?: string;
  /** The PR or merge request it came from, when the merge message or the host names one. */
  prNumber?: number;
  repoKey: RepoKey;
  route: LandingRoute;
  sha: CommitSha;
  subject: string;
  /** The write task whose work it is: its Change's, or the one whose branch it came from. */
  taskId?: TaskId;
};

export type WorkListInput = {
  base?: string;
  /**
   * false: leave out what each writer has changed so far, which asks its machine; a claim keeps its paths.
   * Default true.
   */
  paths?: boolean;
  projectRef?: ProjectRef;
  /** The repo's origin remote, in any form. Give it or projectRef. */
  repo?: string;
};

export type WorkListOutput = {
  items: WorkItem[];
  next?: string;
  /**
   * Commits that reached the base outside the train (a PR merged by hand, a direct push) in the last 24 h, newest
   * first.
   */
  recentLandings: RecentLanding[];
  scope: WorkScope;
  truncated?: boolean;
  /** No project is bound to the repo yet, so fleetd's agents' work on it may be missing from the items. */
  warning?: string;
};

/** A piece of work in flight that new work may repeat, and why the matcher thinks so. */
export type WorkMatch = {
  item: WorkItem;
  strength: MatchStrength;
  /** "same #42", "3 shared words: dark, mode, toggle; same file app/theme.ts". */
  why: string;
};

/** A message the agent or its person wrote. Secrets are replaced by `[secret]`. */
export type WorkMessage = {
  at: Timestamp;
  id: string;
  role: TailRole;
  /** The last 2000 characters of a longer message. */
  text: string;
};

/** The repo and base branch work lands on: what the in-flight view is read for. */
export type WorkScope = {
  base: string;
  repoKey: RepoKey;
};

/** One step of an agent's work. */
export type WorkStep = WorkMessage & {
  kind: "message";
} | WorkAction & {
  kind: "action";
};

/** A bot's usage over the period. */
export type WorkspaceUsageBot = {
  counts: WorkspaceUsageCounts;
  /** The bot's name as people read it. Without a `projectRef`: "Removed bots" for those removed since, together, and
   * "Helpers" for fleetd's own short runs that were for no bot; "Helpers and removed bots" has only agent hours,
   * those of both together, as hours aren't kept by run. */
  name: string;
  /** Absent: no one bot the workspace has. */
  projectRef?: ProjectRef;
};

/**
 * What a person, a bot or the whole workspace did over a period: counts only, never what a message said. A person's
 * orders, agents, agent time and merges are those of the orders they started.
 */
export type WorkspaceUsageCounts = {
  /** Agents started: writers, readers and reviewers. */
  agents: number;
  /** Agents' working time (thinking, tools, starting up), not their waits; counted by UTC day. */
  agentMs: number;
  /** Approvals and secret requests answered. */
  approvals: number;
  /** The median time from the ask to its PR merged, over the merges that know their ask; absent with none. */
  askToMergeMs?: number;
  /** fleetd cloud: time on fleetd's computers. Absent on a self-hosted workspace. */
  computerMs?: number;
  /** Agents that failed, and orders stopped before they were done. */
  failed: number;
  /** PRs merged through fleetd (the merge train, or by hand from fleetd). */
  merged: number;
  /** Messages a person wrote to a lead. */
  messages: number;
  /** Orders started. */
  orders: number;
  /** fleetd cloud: what that time cost, in `currency`'s cents. Absent on a self-hosted workspace. */
  spendCents?: number;
  /** What its model runs took. Absent from an older workspace; in `previous`, also when the period before began before
   * `tokensSince`, so the two wouldn't compare. */
  tokens?: WorkspaceUsageTokens;
};

/**
 * What model runs took: leads', agents' and reviews'. The four kinds of token never overlap, whatever way the model's
 * provider counts cached ones. A person's or a bot's are those of the runs they are answerable for: an agent's, its
 * order's starter's; a lead's turn, the starters of the orders it was about (shared evenly), else who last wrote to it.
 */
export type WorkspaceUsageTokens = {
  /** The part of `valueUsd` that ran on the workspace's own keys, which their providers bill. Absent: none known. */
  billedUsd?: number;
  /** Input tokens a cache served. */
  cacheReadTokens: number;
  /** Input tokens written to a cache. */
  cacheWriteTokens: number;
  /** Some of `valueUsd` is the tokens at published prices, as their runner reported no value. */
  estimated?: true;
  /** Input tokens no cache served. */
  inputTokens: number;
  outputTokens: number;
  /** Runs' time from start to end. */
  runMs: number;
  runs: number;
  /** Tokens of a model fleetd knows no published price for, or of a run whose cost can't be known: counted above, no part of `valueUsd`. Absent: none. */
  unpricedTokens?: number;
  /** Token value: what the tokens are worth at the provider's published API prices, or what the runner itself reported.
   * On a person's own plan nobody is billed it. */
  valueUsd: number;
};

/** One model's part of a period, or of one kind of work in it. */
export type WorkspaceUsageModel = {
  /** An added endpoint is its own: `@<connection id>`. Absent for a model of none fleetd knows. */
  company?: AiCompany;
  companyName?: string;
  /** Its id as its provider lists it, `@<connection id>/<id>` on an added endpoint; empty for runs whose model wasn't recorded. */
  model: string;
  /** Plain model name (e.g. `Opus 5.6`). */
  modelName: string;
  tokens: WorkspaceUsageTokens;
};

/** One model's part of a day. */
export type WorkspaceUsageDayModel = {
  /** As in the period's `models`. */
  model: string;
  /** All four kinds together. */
  tokens: number;
  valueUsd: number;
};

/** One kind of work's part of a period. */
export type WorkspaceUsageWork = {
  /** `lead`: leads' turns; `agent`: agents that write or read; `review`: reviews and screen checks; `other`: the rest. */
  kind: "lead" | "agent" | "review" | "other";
  /** Its models, most value first. */
  models: WorkspaceUsageModel[];
  tokens: WorkspaceUsageTokens;
};

/** One calendar day in `tz`. */
export type WorkspaceUsageDay = {
  agentMs: number;
  /** fleetd cloud only. */
  computerMs?: number;
  date: LocalDate;
  failed: number;
  merged: number;
  /** The day's tokens by model, most value first. */
  models?: WorkspaceUsageDayModel[];
  orders: number;
  /** fleetd cloud only. */
  spendCents?: number;
  tokens?: WorkspaceUsageTokens;
};

export type WorkspaceFindInput = {
  limit?: number;
  /** The bot the person has open: among equal matches, its own come first. */
  near?: ProjectRef;
  /** Words and "quoted phrases", read as `chat_find` reads them: every one must be in the title, name or text. */
  words: string;
};

/** The words' place in a report's or a file's text: one line around the first of them, as a ChatFindHit's. */
export type WorkspaceFindLine = {
  /** Where the words are in `text`: `[start, end)` in UTF-16 code units, sorted, not overlapping. */
  marks: [number, number][];
  text: string;
};

export type WorkspaceFindMessage = {
  hit: ChatFindHit;
  projectRef: ProjectRef;
};

/** A report holding every word, by its newest version. */
export type WorkspaceFindReport = {
  at: Timestamp;
  format: ArtifactFormat;
  line?: WorkspaceFindLine;
  name: ArtifactName;
  projectRef: ProjectRef;
  title: string;
  /** Where the words are in `title`. */
  titleMarks: [number, number][];
  version: number;
};

/**
 * A file holding every word, by its newest version. One whose text the workspace can't read (a PDF, an image) is found
 * by its name.
 */
export type WorkspaceFindFile = {
  file: ChatFile;
  line?: WorkspaceFindLine;
  /** Where the words are in the file's name. */
  nameMarks: [number, number][];
  projectRef: ProjectRef;
};

/** `workspace_find`: what holds every word in the bots the caller may read, archived ones left out. */
export type WorkspaceFindOutput = {
  /** The words in a row first, then in the name, then in the bot `near`, then newest. */
  files: WorkspaceFindFile[];
  /** The workspace is still indexing older ones: they may be missing. */
  indexing?: true;
  /** The words in a row first, then in the bot `near`, then newest. */
  messages: WorkspaceFindMessage[];
  next?: string;
  /** The words in a row first, then in the title, then in the bot `near`, then newest. */
  reports: WorkspaceFindReport[];
  truncated?: boolean;
};

export type WorkspaceUsageInput = {
  /** The last 7, 30 or 90 calendar days in `tz`, today included. */
  days: 7 | 30 | 90;
  tz: TimeZone;
};

/** A person's usage over the period. */
export type WorkspaceUsageMember = {
  counts: WorkspaceUsageCounts;
  person: PersonRef;
  /** They were removed from the workspace; what they did still counts. */
  removed?: boolean;
  role: HubRole;
};

/** The workspace right now. */
export type WorkspaceUsageNow = {
  /** Agents waiting for a free slot. */
  queued: number;
  /** Agents running. */
  running: number;
  /** Approvals and secret requests waiting for an answer. */
  waiting: number;
};

/** One agent's move from its person's own plan to the workspace's key. */
export type WorkspaceUsageKeyFallback = {
  at: Timestamp;
  person: PersonRef;
  projectRef?: ProjectRef;
  /** `claude`, `google`, `openai` or `xai`. */
  provider: string;
  /** "Ran on the workspace key: Bob's Claude plan hit its limit." */
  text: string;
  /** `signed_out`: the person's own sign-in was removed under running work; absent: their plan hit its limit. */
  why?: "signed_out";
};

/** One model lane's review usage and cost over the period (Usage › Review). */
export type WorkspaceUsageReviewLane = {
  /** Agents' working time (thinking, tools, starting up) in milliseconds. */
  agentMs: number;
  /** The model's company (`claude`, `google`, `openai`, `xai`), or an added endpoint's (`@k3f9x2ab`). */
  company: AiCompany;
  /** Plain company name (`Claude`, `Google Antigravity`, `OpenAI`), or the endpoint's name. */
  companyName: string;
  /** Cost in USD (reported by the runner where available, else estimated from tokens). */
  costUsd: number;
  /** True when any run in this lane had no runner-reported cost and used token pricing. */
  estimated?: boolean;
  /** Input tokens (uncached + cached) across the lane's runs. */
  inputTokens: number;
  /** The model id (e.g. `claude-opus-5-5`, `gemini-4-neon`, `gpt-6.2-sol`). */
  model: string;
  /** Plain model name (e.g. `Opus 5.5`, `Gemini 4 Neon`, `GPT-6.2 Sol`). */
  modelName: string;
  /** Runs on an added endpoint that publishes no price or left what they cost unknown, or on a model with no published price: `costUsd` leaves them out. */
  noPrice?: true;
  /** Output tokens across the lane's runs. */
  outputTokens: number;
  /** Review runs completed in the period. */
  runs: number;
};

/** Settings › Workspace › Usage › Review: review runs and cost per model lane over the period. */
export type WorkspaceUsageReview = {
  /** Total working time of review runs over the period, in milliseconds. */
  agentMs: number;
  /** Total review cost in USD across all lanes. */
  costUsd: number;
  /** How many of `runs` the token totals don't have, so `work` doesn't either. Absent: none. */
  earlierRuns?: number;
  /** True when any lane's cost includes token-based estimates. */
  estimated?: boolean;
  /** One row per `(company, model)` lane with runs in the period, highest cost first. */
  lanes: WorkspaceUsageReviewLane[];
  /** Total review runs over the period. */
  runs: number;
};

/** Settings › Workspace › Usage, whole for the workspace's owners and admins only; a member's own device gets their own counts alone (`members` and `total`), nobody else's. */
export type WorkspaceUsageOutput = {
  /** From when machines say what a run ran on: the first one known. Earlier ones are in no `billedUsd`. Absent: none yet. */
  billedSince?: Timestamp;
  /** Each bot with any count in the period, most agent time first. */
  bots: WorkspaceUsageBot[];
  /** fleetd cloud: the currency of every `spendCents`. */
  currency?: string;
  /** Every calendar day of the period, oldest first, empty days included. */
  days: WorkspaceUsageDay[];
  /** Work on a person's own plan that went on on the workspace's key when the plan hit its limit, over the last 30 days
   * whatever the period, newest first. */
  keyFallbacks?: WorkspaceUsageKeyFallback[];
  /** Each person on the workspace, and each removed one with any count in the period; most agent time first. */
  members: WorkspaceUsageMember[];
  /** fleetd cloud: closed runs in the period whose tokens were never told in full, each once: `total.tokens` leaves out what is missing. Absent: none known. */
  missingTokenRuns?: number;
  /** Each model that ran in the period, most value first; they add up to `total.tokens`. */
  models?: WorkspaceUsageModel[];
  next?: string;
  now: WorkspaceUsageNow;
  /** The period of the same length just before, for the whole workspace. */
  previous: WorkspaceUsageCounts;
  /** Review runs and cost per model lane over the period; absent when no review ran. */
  review?: WorkspaceUsageReview;
  since: Timestamp;
  /** Runs recorded earlier are still being added up, so this answer has no tokens at all yet, never a part of them. */
  tokensPending?: boolean;
  /** From when runs' tokens are recorded: the first run counted. Absent: none yet. */
  tokensSince?: Timestamp;
  /** The whole workspace over the period. */
  total: WorkspaceUsageCounts;
  truncated?: boolean;
  /** Work no person started (automations, the merge train's fixes, agents' own): in `total`, not in any member's. */
  unattributed: WorkspaceUsageCounts;
  until: Timestamp;
  /** Each kind of work with a run in the period; they add up to `total.tokens`. */
  work?: WorkspaceUsageWork[];
};

export type Workstream = {
  /** Absent while draft. */
  brief?: Brief;
  createdAt: Timestamp;
  /** A new mail started it, or work a mail started opened it: nothing goes out from it, in any approval mode. */
  fromMail?: true;
  headline?: string;
  headlineAt?: Timestamp;
  projectRef: ProjectRef;
  /** An incident order's close: what its retry showed, or what still blocks it. */
  recovery?: IncidentRecovery;
  /** An incident order: when its lead last said the same failure was reported again. */
  recurredAt?: Timestamp;
  source: WorkstreamSource;
  /**
   * The person whose message started it: the writer of the first human message in the lead's turn that opened the
   * order. Absent for an order the lead opened with no person's message in its turn (an automation's, a train fix's,
   * an agent's), and from a hub before people.
   */
  startedBy?: PersonRef;
  state: WorkstreamState;
  title: string;
  updatedAt: Timestamp;
  workstreamId: WorkstreamId;
};

/** `workstream.created`, `workstream.running`, `workstream.state`, `workstream.done`. */
export type WorkstreamEventData = {
  /** workstream.state: the brief was set or edited. */
  briefEdited?: boolean;
  by?: string;
  /** workstream.state (stopped) and workstream.done: why, and who. */
  reason?: string;
  /** workstream.state: the new state. */
  state?: WorkstreamState;
  workstreamId: WorkstreamId;
};

export type WorkstreamId = string;

export type WorkstreamListInput = {
  limit?: number;
  machineId?: MachineId;
  projectId?: ProjectId;
  state?: WorkstreamState;
};

export type WorkstreamListOutput = {
  next?: string;
  truncated?: boolean;
  /** Newest first. */
  workstreams: Workstream[];
};

export type WorkstreamSource = {
  at: Timestamp;
  /** Who submitted it: an agent keyId, "human" or "lead:<machineId>/<projectId>". */
  by: string;
  channel: IntakeChannel;
  text: string;
};

export type WorkstreamState = "done" | "stopped" | "open";

/** Where a writer's worktree branch started: the remote's default branch, freshly fetched unless `error` says why not. */
export type WorktreeBase = {
  error?: BaseError;
  /**
   * When `ref` was last fetched: by this start, else by the one whose copy it fell back to. Absent for a local
   * branch, or when git can't tell.
   */
  fetchedAt?: Timestamp;
  /**
   * A fork (an `upstream` remote beside it) only: the commits upstream's default branch has that `ref` lacks, as
   * last fetched.
   */
  forkBehind?: number;
  /** "origin/main"; a local branch when there is no remote, or no copy of the remote's. */
  ref: string;
  sha: string;
};

/** What runs in each new worktree of a project before its agent starts: install dependencies, generate code. */
export type WorktreeSetup = {
  /**
   * In order, each with `sh -c` in the worktree and the project's variables (the order's too), each within 10
   * minutes; the first that fails stops the rest, and the agent starts anyway, told what failed.
   */
  commands?: string[];
  /**
   * Files whose contents decide what setup makes, such as lockfiles. A worktree an earlier agent set up with the
   * same commands, while these held the same contents, is not set up again. None listed: the repo's tracked lockfiles
   * (pnpm-lock.yaml, package-lock.json, yarn.lock, bun.lock), and with none of those either, setup always runs.
   */
  inputs?: SetupInput[];
};

/**
 * The worktrees one nightly cleanup kept in a project because they hold work that exists nowhere else, as one line
 * that opens to each: what frees it is pushing or deleting that work.
 */
export type WorktreesKept = {
  items: KeptWorktree[];
};

export type JobFile = {
  name: string;
  data: string;
  sha256: string;
};

export type JobRunInput = {
  projectRef: ProjectRef;
  attemptRef?: string;
  size: string;
  setup: string;
  setupSha256: string;
  command: string;
  timeoutSec?: number;
  files?: JobFile[];
  secretName?: string;
  sealedSecret?: string;
  setupSecretName?: string;
  sealedSetupSecret?: string;
  runtime?: "podman";
};

export type JobTarget = {
  projectRef: ProjectRef;
  jobId: string;
};

export type JobLookup =
  | {
      projectRef: ProjectRef;
      jobId: string;
    }
  | {
      projectRef: ProjectRef;
      attemptRef: string;
    };

export type JobAck = {
  setupSha256?: string;
  setupOutcome?: "succeeded" | "failed" | "timed_out";
  commandStartedAt?: string;
  commandExitedAt?: string;
  commandExitCode?: number;
  processesGone?: boolean;
  finalAt?: string;
  lastContactAt?: string;
  stopCause?: "exit" | "timeout" | "cancel" | "lost";
};

export type JobReceipts = {
  allocated: { computerRef: string; size: string; at: string } | null;
  releaseRequestedAt: string | null;
  stoppedAt: string | null;
  stopCause: string | null;
  billingEndedAt: string | null;
  physical: { state: "unknown" | "absent" | "delete_acknowledged"; at: string | null };
};

export type JobRecord = {
  jobId: string;
  attemptRef?: string;
  ack?: JobAck;
  receipts?: JobReceipts;
  state: "starting" | "running" | "succeeded" | "failed" | "timed_out" | "cancelled";
  size: string;
  createdAt: string;
  startedAt: string | null;
  stoppedAt: string | null;
  exitCode: number | null;
  outputTail: string;
  costUsd: number | null;
};

export type JobOutput = {
  job: JobRecord;
};

export type JobListInput = {
  projectRef: ProjectRef;
};

export type JobListOutput = {
  jobs: JobRecord[];
};

/** Every tool the app can `call`: its input and its output. */
export interface ToolMap {
  job_run: { input: JobRunInput; output: JobOutput };
  job_show: { input: JobLookup; output: JobOutput };
  job_cancel: { input: JobTarget; output: JobOutput };
  job_list: { input: JobListInput; output: JobListOutput };
  actions_list: { input: ActionsListInput; output: ActionsListOutput };
  agent_messages: { input: AgentMessagesInput; output: AgentMessagesOutput };
  agent_work: { input: AgentWorkInput; output: AgentWorkOutput };
  agents_list: { input: AgentsListInput; output: AgentsListOutput };
  ai_chip_catalog: { input: AiChipCatalogInput; output: AiChipCatalogOutput };
  ai_connection_add: { input: AiConnectionAddInput; output: AiConnectionAddOutput };
  ai_connection_model_add: { input: AiConnectionModelAddInput; output: AiConnectionModelAddOutput };
  ai_connection_model_remove: { input: AiConnectionModelRemoveInput; output: AiConnectionModelRemoveOutput };
  ai_connection_model_set: { input: AiConnectionModelSetInput; output: AiConnectionModelSetOutput };
  ai_connection_models_get: { input: AiConnectionModelsGetInput; output: AiConnectionModelsGetOutput };
  ai_connection_remove: { input: AiConnectionRemoveInput; output: AiConnectionRemoveOutput };
  ai_connection_set: { input: AiConnectionSetInput; output: AiConnectionSetOutput };
  ai_connection_test: { input: AiConnectionTestInput; output: AiConnectionTestOutput };
  ai_connections_get: { input: AiConnectionsGetInput; output: AiConnectionsGetOutput };
  ai_model_add: { input: AiModelAddInput; output: AiModelAddOutput };
  ai_model_remove: { input: AiModelRemoveInput; output: AiModelRemoveOutput };
  ai_model_set: { input: AiModelSetInput; output: AiModelSetOutput };
  ai_models_get: { input: AiModelsGetInput; output: AiModelsGetOutput };
  ai_picks_get: { input: AiPicksGetInput; output: AiPicksGetOutput };
  ai_picks_set: { input: AiPicksSetInput; output: AiPicksSetOutput };
  ai_preset_add: { input: AiPresetAddInput; output: AiPresetAddOutput };
  ai_preset_delete: { input: AiPresetDeleteInput; output: AiPresetDeleteOutput };
  ai_preset_rename: { input: AiPresetRenameInput; output: AiPresetRenameOutput };
  ai_presets_get: { input: AiPresetsGetInput; output: AiPresetsGetOutput };
  ai_setup_preview: { input: AiSetupPreviewInput; output: AiSetupPreviewOutput };
  ai_setup_set: { input: AiSetupSetInput; output: AiSetupSetOutput };
  ai_setups_get: { input: AiSetupsGetInput; output: AiSetupsGetOutput };
  antigravity_status: { input: AntigravityStatusInput; output: AntigravityStatusOutput };
  app_build_report: { input: AppBuildReportInput; output: AppBuildReportOutput };
  app_error_report: { input: AppErrorReportInput; output: AppErrorReportOutput };
  approval_answer: { input: ApprovalAnswerInput; output: ApprovalAnswerOutput };
  artifact_get: { input: ArtifactGetInput; output: ArtifactGetOutput };
  artifacts_list: { input: ArtifactsListInput; output: ArtifactsListOutput };
  attachment_get: { input: AttachmentGetInput; output: AttachmentGetOutput };
  attachment_link: { input: AttachmentLinkInput; output: AttachmentLinkOutput };
  attachment_part: { input: AttachmentPartInput; output: AttachmentPartOutput };
  attachment_put: { input: AttachmentPutInput; output: AttachmentPutOutput };
  attachment_remove: { input: AttachmentRemoveInput; output: AttachmentRemoveOutput };
  audit_list: { input: AuditListInput; output: AuditListOutput };
  automation_create: { input: AutomationCreateInput; output: AutomationCreateOutput };
  automation_delete: { input: AutomationDeleteInput; output: AutomationDeleteOutput };
  automation_list: { input: AutomationListInput; output: AutomationListOutput };
  automation_pause: { input: AutomationPauseInput; output: AutomationPauseOutput };
  automation_rotate: { input: AutomationRotateInput; output: AutomationRotateOutput };
  automation_run: { input: AutomationRunInput; output: AutomationRunOutput };
  automation_runs: { input: AutomationRunsInput; output: AutomationRunsOutput };
  automation_update: { input: AutomationUpdateInput; output: AutomationUpdateOutput };
  browser_egress_get: { input: BrowserEgressGetInput; output: BrowserEgressState };
  browser_egress_set: { input: BrowserEgressSetInput; output: BrowserEgressState };
  browser_ask_again: { input: BrowserAskAgainInput; output: BrowserAskAgainOutput };
  browser_control: { input: BrowserControlInput; output: BrowserControlOutput };
  browser_download_send: { input: BrowserDownloadSendInput; output: BrowserDownloadSendOutput };
  browser_recording_get: { input: BrowserRecordingGetInput; output: BrowserRecordingGetOutput };
  browser_retention_set: { input: BrowserRetentionSetInput; output: BrowserRetentionSetOutput };
  browser_sessions: { input: BrowserSessionsInput; output: BrowserSessionsOutput };
  cap_set: { input: CapSetInput; output: CapSetOutput };
  changes_list: { input: ChangesListInput; output: ChangesListOutput };
  chat_ask_dismiss: { input: ChatAskDismissInput; output: ChatAskDismissOutput };
  chat_find: { input: ChatFindInput; output: ChatFindOutput };
  chat_history: { input: ChatHistoryInput; output: ChatHistoryOutput };
  chat_mentions: { input: ChatMentionsInput; output: ChatMentionsOutput };
  chat_message_pin: { input: ChatMessagePinInput; output: ChatMessagePinsOutput };
  chat_message_pins: { input: ChatMessagePinsInput; output: ChatMessagePinsOutput };
  chat_nudge_clear: { input: ChatNudgeClearInput; output: ChatNudgeClearOutput };
  chat_pins_get: { input: ChatPinsGetInput; output: ChatPinsGetOutput };
  chat_pins_set: { input: ChatPinsSetInput; output: ChatPinsSetOutput };
  chat_reads_get: { input: ChatReadsGetInput; output: ChatReadsGetOutput };
  chat_reads_set: { input: ChatReadsSetInput; output: ChatReadsSetOutput };
  chat_sections_get: { input: ChatSectionsGetInput; output: ChatSectionsGetOutput };
  chat_sections_set: { input: ChatSectionsSetInput; output: ChatSectionsSetOutput };
  chat_send: { input: ChatSendInput; output: ChatSendOutput };
  chat_start_now: { input: ChatStartNowInput; output: ChatStartNowOutput };
  chat_stop: { input: ChatStopInput; output: ChatStopOutput };
  checklist_get: { input: ChecklistGetInput; output: ChecklistGetOutput };
  checklist_remove: { input: ChecklistRemoveInput; output: ChecklistRemoveOutput };
  claude_account_test: { input: ClaudeAccountTestInput; output: ClaudeAccountTestOutput };
  claude_accounts_get: { input: ClaudeAccountsGetInput; output: ClaudeAccountsGetOutput };
  claude_choice_set: { input: ClaudeChoiceSetInput; output: ClaudeChoiceSetOutput };
  claude_hub_api_remove: { input: ClaudeHubApiRemoveInput; output: ClaudeHubApiRemoveOutput };
  claude_hub_api_set: { input: ClaudeHubApiSetInput; output: ClaudeHubApiSetOutput };
  claude_settings_set: { input: ClaudeSettingsSetInput; output: ClaudeSettingsSetOutput };
  claude_signin: { input: ClaudeSigninInput; output: ClaudeSigninOutput };
  claude_subscription_remove: { input: ClaudeSubscriptionRemoveInput; output: ClaudeSubscriptionRemoveOutput };
  claude_subscription_set: { input: ClaudeSubscriptionSetInput; output: ClaudeSubscriptionSetOutput };
  decisions_list: { input: DecisionsListInput; output: DecisionsListOutput };
  decisions_overturn: { input: DecisionsOverturnInput; output: DecisionsOverturnOutput };
  decisions_record: { input: DecisionsRecordInput; output: DecisionsRecordOutput };
  decisions_search: { input: DecisionsSearchInput; output: DecisionsSearchOutput };
  device_revoke: { input: DeviceRevokeInput; output: DeviceRevokeOutput };
  doctor_fix: { input: DoctorFixInput; output: DoctorFixOutput };
  doctor_list: { input: DoctorListInput; output: DoctorListOutput };
  events_list: { input: EventsListInput; output: EventsListOutput };
  events_wait: { input: EventsWaitInput; output: EventsWaitOutput };
  fleetd_status: { input: FleetdStatusInput; output: FleetdStatusOutput };
  gemini_key_remove: { input: GeminiKeyRemoveInput; output: GeminiKeyRemoveOutput };
  gemini_key_set: { input: GeminiKeySetInput; output: GeminiKeySetOutput };
  gemini_key_test: { input: GeminiKeyTestInput; output: GeminiKeyTestOutput };
  github_app_create: { input: GithubAppCreateInput; output: GithubAppCreateOutput };
  github_app_get: { input: GithubAppGetInput; output: GithubAppGetOutput };
  github_app_manifest: { input: GithubAppManifestInput; output: GithubAppManifestOutput };
  github_app_remove: { input: GithubAppRemoveInput; output: GithubAppRemoveOutput };
  github_app_test: { input: GithubAppTestInput; output: GithubAppTestOutput };
  github_connect: { input: GithubConnectInput; output: GithubConnectOutput };
  github_disconnect: { input: GithubDisconnectInput; output: GithubDisconnectOutput };
  google_connect: { input: GoogleConnectInput; output: GoogleConnectOutput };
  google_key_set: { input: GoogleKeySetInput; output: GoogleKeySetOutput };
  host_app_disconnect: { input: HostAppDisconnectInput; output: HostAppDisconnectOutput };
  host_app_get: { input: HostAppGetInput; output: HostAppGetOutput };
  host_app_guide: { input: HostAppGuideInput; output: HostAppGuideOutput };
  host_app_install: { input: HostAppInstallInput; output: HostAppInstallOutput };
  host_app_key_set: { input: HostAppKeySetInput; output: HostAppKeySetOutput };
  host_app_repo_check: { input: HostAppRepoCheckInput; output: HostAppRepoCheckOutput };
  host_app_repos: { input: HostAppReposInput; output: HostAppReposOutput };
  host_app_rules: { input: HostAppRulesInput; output: HostAppRulesOutput };
  host_app_test: { input: HostAppTestInput; output: HostAppTestOutput };
  https_address_add: { input: HttpsAddressAddInput; output: SignIns };
  hub_info: { input: HubInfoInput; output: HubInfoOutput };
  hub_move_cancel: { input: HubMoveCancelInput; output: HubMoveOutput };
  hub_move_resume: { input: HubMoveResumeInput; output: HubMoveOutput };
  hub_move_start: { input: HubMoveStartInput; output: HubMoveOutput };
  hub_move_status: { input: HubMoveStatusInput; output: HubMoveOutput };
  hub_restart: { input: HubRestartInput; output: HubRestartOutput };
  hub_update: { input: HubUpdateInput; output: HubUpdateOutput };
  hub_update_settings: { input: HubUpdateSettingsInput; output: HubUpdateOutput };
  hub_update_status: { input: HubUpdateStatusInput; output: HubUpdateOutput };
  inbox_answer: { input: InboxAnswerInput; output: InboxAnswerOutput };
  inbox_list: { input: InboxListInput; output: InboxListOutput };
  inbox_set: { input: InboxSetInput; output: InboxSetOutput };
  inbox_undo: { input: InboxUndoInput; output: InboxUndoOutput };
  invite_create: { input: InviteCreateInput; output: InviteCreateOutput };
  invite_revoke: { input: InviteRevokeInput; output: InviteRevokeOutput };
  lead_start: { input: LeadStartInput; output: LeadStartOutput };
  mac_code_create: { input: MacCodeCreateInput; output: MacCodeCreateOutput };
  mac_code_status: { input: MacCodeStatusInput; output: MacCodeStatusOutput };
  machine_add: { input: MachineAddInput; output: MachineAddOutput };
  machine_add_plan: { input: MachineAddPlanInput; output: MachineAddPlanOutput };
  machine_add_status: { input: MachineAddStatusInput; output: MachineAddStatusOutput };
  machine_antigravity_login: { input: MachineAntigravityLoginInput; output: MachineAntigravityLoginOutput };
  machine_claude_login: { input: MachineClaudeLoginInput; output: MachineClaudeLoginOutput };
  machine_hosts: { input: MachineHostsInput; output: MachineHostsOutput };
  machine_join: { input: MachineJoinInput; output: MachineJoinOutput };
  machine_remove: { input: MachineRemoveInput; output: MachineRemoveOutput };
  machine_roles: { input: MachineRolesInput; output: MachineRolesOutput };
  machine_roles_set: { input: MachineRolesSetInput; output: MachineRolesSetOutput };
  mcp_oauth_start: { input: McpOauthStartInput; output: McpOauthStartOutput };
  names_get: { input: NamesGetInput; output: NamesGetOutput };
  oauth_finish: { input: OauthFinishInput; output: OauthFinishOutput };
  mcp_server_remove: { input: McpServerRemoveInput; output: McpServerRemoveOutput };
  mcp_server_set: { input: McpServerSetInput; output: McpServerSetOutput };
  mcp_server_test: { input: McpServerTestInput; output: McpServerTestOutput };
  mcp_servers_get: { input: McpServersGetInput; output: McpServersGetOutput };
  memory_get: { input: MemoryGetInput; output: MemoryGetOutput };
  memory_import: { input: MemoryImportInput; output: MemoryImportOutput };
  memory_refresh_run: { input: MemoryRefreshRunInput; output: MemoryRefreshRunOutput };
  memory_set: { input: MemorySetInput; output: MemorySetOutput };
  memory_undo: { input: MemoryUndoInput; output: MemoryUndoOutput };
  memory_hold_answer: { input: MemoryHoldAnswerInput; output: MemoryHoldAnswerOutput };
  metrics_get: { input: MetricsGetInput; output: MetricsGetOutput };
  model_accounts_get: { input: ModelAccountsGetInput; output: ModelAccountsGetOutput };
  model_choice_set: { input: ModelChoiceSetInput; output: ModelChoiceSetOutput };
  model_signin: { input: ModelSigninInput; output: ModelSigninOutput };
  model_signin_remove: { input: ModelSigninRemoveInput; output: ModelSigninRemoveOutput };
  onepassword_cards: { input: OnePasswordCardsInput; output: OnePasswordCardsOutput };
  onepassword_get: { input: OnePasswordGetInput; output: OnePasswordGetOutput };
  onepassword_remove: { input: OnePasswordRemoveInput; output: OnePasswordRemoveOutput };
  onepassword_set: { input: OnePasswordSetInput; output: OnePasswordSetOutput };
  onepassword_test: { input: OnePasswordTestInput; output: OnePasswordTestOutput };
  openai_key_remove: { input: OpenaiKeyRemoveInput; output: OpenaiKeyRemoveOutput };
  openai_key_set: { input: OpenaiKeySetInput; output: OpenaiKeySetOutput };
  openai_key_test: { input: OpenaiKeyTestInput; output: OpenaiKeyTestOutput };
  openai_status: { input: OpenaiStatusInput; output: OpenaiStatusOutput };
  xai_key_remove: { input: XaiKeyRemoveInput; output: XaiKeyRemoveOutput };
  xai_key_set: { input: XaiKeySetInput; output: XaiKeySetOutput };
  xai_key_test: { input: XaiKeyTestInput; output: XaiKeyTestOutput };
  xai_status: { input: XaiStatusInput; output: XaiStatusOutput };
  order_get: { input: OrderGetInput; output: OrderGetOutput };
  orders_board: { input: OrdersBoardInput; output: OrdersBoardOutput };
  pair_code_create: { input: PairCodeCreateInput; output: PairCodeCreateOutput };
  people_list: { input: PeopleListInput; output: PeopleListOutput };
  person_avatar_get: { input: PersonAvatarGetInput; output: ProjectAvatarGetOutput };
  person_avatar_set: { input: PersonAvatarSetInput; output: PersonAvatarSetOutput };
  person_leave: { input: PersonLeaveInput; output: PersonRemoveOutput };
  person_name_set: { input: PersonNameSetInput; output: PersonNameSetOutput };
  person_remove: { input: PersonRemoveInput; output: PersonRemoveOutput };
  person_set: { input: PersonSetInput; output: PersonSetOutput };
  personal_computer_disable: { input: PersonalComputerDisableInput; output: PersonalComputerDisableOutput };
  personal_computer_enable: { input: PersonalComputerEnableInput; output: PersonalComputerEnableOutput };
  personal_computer_list: { input: PersonalComputerListInput; output: PersonalComputerListOutput };
  personal_computer_stop: { input: PersonalComputerStopInput; output: PersonalComputerStopOutput };
  phone_set: { input: PhoneSetInput; output: PhoneSetOutput };
  pr_comment: { input: PrCommentInput; output: PrCommentOutput };
  pr_diff: { input: PrDiffInput; output: PrDiffOutput };
  pr_files: { input: PrFilesInput; output: PrFilesOutput };
  pr_get: { input: PrGetInput; output: PrGetOutput };
  pr_list: { input: PrListInput; output: PrListOutput };
  pr_thread_resolve: { input: PrThreadResolveInput; output: PrThreadResolveOutput };
  profile_create: { input: ProfileCreateInput; output: ProfileCreateOutput };
  profile_delete: { input: ProfileDeleteInput; output: ProfileDeleteOutput };
  profile_update: { input: ProfileUpdateInput; output: ProfileUpdateOutput };
  profiles_guide_set: { input: ProfilesGuideSetInput; output: ProfilesGuideSetOutput };
  profiles_list: { input: ProfilesListInput; output: ProfilesListOutput };
  project_add: { input: ProjectAddInput; output: ProjectAddOutput };
  project_approvals: { input: ProjectApprovalsInput; output: ProjectApprovalsOutput };
  project_approvals_set: { input: ProjectApprovalsSetInput; output: ProjectApprovalsSetOutput };
  project_archive: { input: ProjectArchiveInput; output: ProjectArchiveOutput };
  project_asks: { input: ProjectAsksInput; output: ProjectAsksOutput };
  project_avatar_get: { input: ProjectAvatarGetInput; output: ProjectAvatarGetOutput };
  project_avatar_set: { input: ProjectAvatarSetInput; output: ProjectAvatarSetOutput };
  project_card_set: { input: ProjectCardSetInput; output: ProjectCardSetOutput };
  project_discover: { input: ProjectDiscoverInput; output: ProjectDiscoverOutput };
  project_env_set: { input: ProjectEnvSetInput; output: ProjectEnvSetOutput };
  project_files: { input: ProjectFilesInput; output: ProjectFilesOutput };
  project_get: { input: ProjectGetInput; output: ProjectGetOutput };
  project_icon_set: { input: ProjectIconSetInput; output: ProjectIconSetOutput };
  project_image_rebuild: { input: ProjectImageRebuildInput; output: ProjectImageRebuildOutput };
  project_purchases: { input: ProjectPurchasesInput; output: ProjectPurchasesOutput };
  project_remove: { input: ProjectRemoveInput; output: ProjectRemoveOutput };
  project_repo_add: { input: ProjectRepoAddInput; output: ProjectRepoAddOutput };
  project_repo_list: { input: ProjectRepoListInput; output: ProjectRepoListOutput };
  project_repo_remove: { input: ProjectRepoRemoveInput; output: ProjectRepoRemoveOutput };
  project_set: { input: ProjectSetInput; output: ProjectSetOutput };
  project_settings_get: { input: ProjectSettingsGetInput; output: ProjectSettingsGetOutput };
  project_setup_undo: { input: ProjectSetupUndoInput; output: ProjectSetupUndoOutput };
  project_settings_set: { input: ProjectSettingsSetInput; output: ProjectSettingsSetOutput };
  project_signins_forget: { input: ProjectSigninsForgetInput; output: ProjectSigninsForgetOutput };
  project_site_revoke: { input: ProjectSiteRevokeInput; output: ProjectSiteRevokeOutput };
  project_sites: { input: ProjectSitesInput; output: ProjectSitesOutput };
  project_stop: { input: ProjectStopInput; output: ProjectStopOutput };
  prompt_get: { input: PromptGetInput; output: PromptGetOutput };
  pr_merge: { input: PrMergeInput; output: PrMergeOutput };
  pr_hold: { input: PrHoldInput; output: PrHoldOutput };
  pr_withdraw: { input: PrWithdrawInput; output: PrWithdrawOutput };
  pr_undo: { input: PrUndoInput; output: PrUndoOutput };
  pr_open_on_host: { input: PrOpenOnHostInput; output: PrOpenOnHostOutput };
  pr_priority: { input: PrPriorityInput; output: PrPriorityOutput };
  prompt_set: { input: PromptSetInput; output: PromptSetOutput };
  push_badge: { input: PushBadgeInput; output: PushBadgeOutput };
  push_device_register: { input: PushDeviceRegisterInput; output: PushDeviceRegisterOutput };
  push_device_remove: { input: PushDeviceRemoveInput; output: PushDeviceRemoveOutput };
  push_devices_list: { input: PushDevicesListInput; output: PushDevicesListOutput };
  push_relay_set: { input: PushRelaySetInput; output: PushRelaySetOutput };
  replay_answer_get: { input: ReplayAnswerGetInput; output: ReplayAnswer };
  replay_answer_set: { input: ReplayAnswerSetInput; output: ReplayAnswer };
  requests_list: { input: RequestsListInput; output: RequestsListOutput };
  review_amend: { input: ReviewAmendInput; output: ReviewAmendOutput };
  review_choose: { input: ReviewChooseInput; output: ReviewChooseOutput };
  sandbox_connect: { input: SandboxConnectInput; output: SandboxState };
  sandbox_disconnect: { input: SandboxDisconnectInput; output: SandboxState };
  sandbox_get: { input: SandboxGetInput; output: SandboxState };
  sandbox_set: { input: SandboxSetInput; output: SandboxState };
  sandbox_test: { input: SandboxTestInput; output: SandboxState };
  sandbox_where_set: { input: SandboxWhereSetInput; output: SandboxState };
  screen_control: { input: ScreenControlInput; output: ScreenControlOutput };
  screen_end: { input: ScreenEndInput; output: ScreenEndOutput };
  screen_open: { input: ScreenOpenInput; output: ScreenOpenOutput };
  screens_count: { input: ScreensCountInput; output: ScreensCountOutput };
  secret_submit: { input: SecretSubmitInput; output: SecretSubmitOutput };
  session_prompt_get: { input: SessionPromptGetInput; output: SessionPromptGetOutput };
  setup_list: { input: SetupListInput; output: SetupListOutput };
  setup_test: { input: SetupTestInput; output: SetupTestOutput };
  share_link_open: { input: ShareLinkOpenInput; output: ShareLinkOpenOutput };
  share_link_renew: { input: ShareLinkRenewInput; output: ShareLinkRenewOutput };
  share_link_revoke: { input: ShareLinkRevokeInput; output: ShareLinkRevokeOutput };
  share_links_list: { input: ShareLinksListInput; output: ShareLinksListOutput };
  share_links_settings_set: { input: ShareLinksSettingsSetInput; output: ShareLinksSettingsSetOutput };
  share_port: { input: SharePortInput; output: SharePortOutput };
  sidebar_order_get: { input: SidebarOrderGetInput; output: SidebarOrderGetOutput };
  sidebar_order_set: { input: SidebarOrderSetInput; output: SidebarOrderSetOutput };
  sign_in_dismiss: { input: SignInDismissInput; output: SignInDismissOutput };
  sign_ins_get: { input: SignInsGetInput; output: SignIns };
  sign_ins_set: { input: SignInsSetInput; output: SignIns };
  skill_delete: { input: SkillDeleteInput; output: SkillDeleteOutput };
  skill_get: { input: SkillGetInput; output: SkillGetOutput };
  skill_install: { input: SkillInstallInput; output: SkillInstallOutput };
  skill_off: { input: SkillOffInput; output: SkillOffOutput };
  skill_revert: { input: SkillRevertInput; output: SkillRevertOutput };
  skill_set: { input: SkillSetInput; output: SkillSetOutput };
  skill_update: { input: SkillUpdateInput; output: SkillUpdateOutput };
  skills_list: { input: SkillsListInput; output: SkillsListOutput };
  status_get: { input: StatusGetInput; output: StatusGetOutput };
  steer_send: { input: SteerSendInput; output: SteerSendOutput };
  steer_withdraw: { input: SteerWithdrawInput; output: SteerWithdrawOutput };
  tailnet_connect: { input: TailnetConnectInput; output: TailnetState };
  tailnet_disconnect: { input: TailnetDisconnectInput; output: TailnetState };
  tailnet_get: { input: TailnetGetInput; output: TailnetState };
  task_get: { input: TaskGetInput; output: TaskGetOutput };
  task_stop: { input: TaskStopInput; output: TaskStopOutput };
  tasks_list: { input: TasksListInput; output: TasksListOutput };
  thread_tail: { input: ThreadTailInput; output: ThreadTailOutput };
  thread_window: { input: ThreadWindowInput; output: ThreadWindowOutput };
  time_breakdown: { input: TimeBreakdownInput; output: TimeBreakdownOutput };
  time_insights: { input: TimeInsightsInput; output: TimeInsightsOutput };
  time_spans: { input: TimeSpansInput; output: TimeSpansOutput };
  timings_get: { input: TimingsGetInput; output: TimingsGetOutput };
  timings_report: { input: TimingsReportInput; output: TimingsReportOutput };
  tool_options_get: { input: ToolOptionsGetInput; output: ToolOptionsGetOutput };
  tool_options_set: { input: ToolOptionsSetInput; output: ToolOptionsSetOutput };
  usage_resume: { input: UsageResumeInput; output: UsageResumeOutput };
  usage_status: { input: UsageStatusInput; output: UsageStatusOutput };
  vault_audit: { input: VaultAuditInput; output: VaultAuditOutput };
  vault_delete: { input: VaultDeleteInput; output: VaultDeleteOutput };
  vault_get: { input: VaultGetInput; output: VaultGetOutput };
  vault_import: { input: VaultImportInput; output: VaultImportOutput };
  vault_import_search: { input: VaultImportSearchInput; output: VaultImportSearchOutput };
  vault_list: { input: VaultListInput; output: VaultListOutput };
  vault_move: { input: VaultMoveInput; output: VaultMoveOutput };
  vault_restore: { input: VaultRestoreInput; output: VaultRestoreOutput };
  vault_reveal: { input: VaultRevealInput; output: VaultRevealOutput };
  vault_rotate: { input: VaultRotateInput; output: VaultRotateOutput };
  vault_save: { input: VaultSaveInput; output: VaultSaveOutput };
  vault_status: { input: VaultStatusInput; output: VaultStatusOutput };
  vault_unlock: { input: VaultUnlockInput; output: VaultUnlockOutput };
  wake_cancel: { input: WakeCancelInput; output: WakeCancelOutput };
  wake_list: { input: WakeListInput; output: WakeListOutput };
  wake_set: { input: WakeSetInput; output: WakeSetOutput };
  work_claim: { input: WorkClaimInput; output: WorkClaimOutput };
  work_done: { input: WorkDoneInput; output: WorkDoneOutput };
  work_list: { input: WorkListInput; output: WorkListOutput };
  workspace_find: { input: WorkspaceFindInput; output: WorkspaceFindOutput };
  workspace_usage: { input: WorkspaceUsageInput; output: WorkspaceUsageOutput };
  workstream_list: { input: WorkstreamListInput; output: WorkstreamListOutput };
}

/** `HubEvent.data` by event type, for the types whose data has a declared shape. */
export interface HubEventDataMap {
  "agents.cap": AgentsCapData;
  "app.presence": AppPresenceData;
  "browser.session": BrowserSessionEventData;
  "change.ci_failed": TrainEventData;
  "change.needs_rebase": TrainEventData;
  "change.queued": TrainEventData;
  "change.ready": TrainEventData;
  "change.refused": TrainEventData;
  "change.state": ChangeStateData;
  "change.thread": ChangeThreadEventData;
  "chat.activity": ChatActivityEventData;
  "chat.mention": ChatMentionEventData;
  "chat.message": ChatMessageEventData;
  "chat.message_pins": ChatMessagePinsEventData;
  "chat.pins": ChatPinsData;
  "chat.reads": ChatReadsData;
  "inbox.changed": InboxChangedData;
  "chat.sections": ChatSectionsData;
  "chat.waiting": ProjectChatState;
  "checklist.changed": ChecklistChangedData;
  "ci.main": CiMainData;
  "hub.update": HubUpdateData;
  "machine.claude_login": MachineClaudeLoginData;
  "machine.guard": MachineGuardData;
  "machine.recovery_paused": RecoveryPausedData;
  "machine.slept": MachineSleptData;
  "machine_add.step": MachineAddStepData;
  "people.changed": PeopleChangedData;
  "personal_computer.changed": PersonalComputerChangedData;
  "pr.merged": TrainEventData;
  "pr.merged_outside": TrainEventData;
  "project.add_failed": ProjectAddFailedData;
  "project.access": ProjectAccessData;
  "project.added": ProjectAddedData;
  "project.clone_progress": CloneProgressData;
  "project.fetch_failed": FetchFailedData;
  "prompt.changed": PromptChangedData;
  "repo.advanced": RepoAdvancedData;
  "request.opened": RequestEventData;
  "request.updated": RequestEventData;
  "screen.wait": ScreenWaitEventData;
  "sidebar.order": SidebarOrderData;
  "source.fresh": SourceFreshData;
  "source.stale": SourceStaleData;
  "steer.acknowledged": SteerEventData;
  "steer.delivered": SteerEventData;
  "steer.failed": SteerEventData;
  "steer.queued": SteerEventData;
  "steer.unacknowledged": SteerEventData;
  "steer.withdrawn": SteerEventData;
  "task.cancelled": TaskEventData;
  "task.completed": TaskEventData;
  "task.failed": TaskEventData;
  "task.kept": TaskEventData;
  "task.queued": TaskEventData;
  "task.running": TaskEventData;
  "task.started": TaskEventData;
  "thread.completed": ThreadEventData;
  "thread.failed": ThreadEventData;
  "thread.interrupted": ThreadEventData;
  "thread.orphaned": ThreadOrphanedData;
  "thread.started": ThreadEventData;
  "thread.usage_limited": UsageEventData;
  "thread.waiting": ThreadEventData;
  "usage.breaker": UsageEventData;
  "usage.resumed": UsageEventData;
  "usage.key_fallback": KeyFallbackData;
  "vault.changed": VaultChangedData;
  "vault.used": VaultUsedData;
  "work.claimed": WorkEventData;
  "work.ended": WorkEventData;
  "work.landed": WorkLandedData;
  "workstream.created": WorkstreamEventData;
  "workstream.done": WorkstreamEventData;
  "workstream.running": WorkstreamEventData;
  "workstream.state": WorkstreamEventData;
}

/**
 * What a watcher watches: `main_ci` the checks on the default branch of the bot's GitHub repo, `deploys` its GitHub
 * deployments' statuses, `other` the one plain sentence in its prompt, through the bot's connections, `checkin` the
 * daily check-in: what stalled or waits on the person, offered once a day with buttons (only a person switches it on).
 */
export type KnownWatchKind = "main_ci" | "deploys" | "other" | "checkin";
/** KnownWatchKind, or a value from a newer hub. */
export type WatchKind = KnownWatchKind | (string & {});

/** How often a watcher looks: every 15 minutes, every hour on the hour, or once a day at 09:00 in the person's zone. */
export type KnownWatchEvery = "15m" | "hour" | "day";
/** KnownWatchEvery, or a value from a newer hub. */
export type WatchEvery = KnownWatchEvery | (string & {});

/** A personal computer's id: `pc_` plus 10 base32 characters. */
export type PersonalComputerId = string;

/** Which OS a person's own computer runs. */
export type PersonalComputerPlatform = "macos" | "linux";

/** What a bot's lead is currently running on a person's own computer. */
export type PersonalComputerActive = {
  runId: string;
  botTitle: string;
  summary: string;
  startedAt: Timestamp;
  count?: number;
  inputMode?: "command" | "screen" | "pointer_keys";
};

/** A person's own computer enabled in the desktop app, separate from machines and the agents' Mac. */
export type PersonalComputer = {
  computerId: PersonalComputerId;
  personId: PersonId;
  name: string;
  platform: PersonalComputerPlatform;
  online: boolean;
  createdAt: Timestamp;
  lastSeenAt?: Timestamp;
  active?: PersonalComputerActive;
};

/** `personal_computer.changed`: a person's own computer changed state. */
export type PersonalComputerChangedData = {
  personId: PersonId;
  computerId?: PersonalComputerId;
  change: "enabled" | "disabled" | "online" | "offline" | "busy" | "idle";
};

export type PersonalComputerListInput = Record<string, never>;
export type PersonalComputerListOutput = {
  computers: PersonalComputer[];
};

export type PersonalComputerEnableInput = {
  name: string;
  platform: PersonalComputerPlatform;
  pubKey: string;
};
export type PersonalComputerEnableOutput = {
  computer: PersonalComputer;
};

export type PersonalComputerDisableInput = {
  computerId: PersonalComputerId;
};
export type PersonalComputerDisableOutput = {
  ok: boolean;
};

export type PersonalComputerStopInput = {
  computerId: PersonalComputerId;
  runId?: string;
};
export type PersonalComputerStopOutput = {
  ok: boolean;
  stopped: boolean;
};
