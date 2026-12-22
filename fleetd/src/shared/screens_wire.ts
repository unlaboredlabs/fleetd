// The node link's frames for screens, sessions hosted elsewhere and the agents' Mac, as the Rust contracts declare them
// (crates/fleetd-contracts/src/{browser,machine_roles,mac,node_link}.rs). The node link isn't rendered to TypeScript,
// so these follow the Rust structs field for field; every frame is `{ t: <snake_case tag>, ...fields }`.
import type {
  BrowserAction,
  BrowserControlTo,
  BrowserFrame,
  BrowserInput,
  BrowserRecordingEntry,
  BrowserSessionId,
  BrowserSessionState,
  BrowserControl,
  ErrorCode,
  ErrorReason,
  HostCheck,
  MachineId,
 
  ProjectId,
  ScreenAppearance,
  ScreenControl,
  ScreenDownload,
  ScreenOrientation,
  SessionHost,
  SessionKind,
  TaskId,
  ThreadId,
  Timestamp,
} from "./contracts.ts";

/** A tool error on the wire (the contracts' McpToolError): `{ code, message, fix?, reason? }`. */
export type McpToolError = { code: ErrorCode; message: string; fix?: string; reason?: ErrorReason };

// ---- capabilities a node lists in its hello (node_link.rs) ----
export const CAP_BROWSER = "browser";
export const CAP_SESSION_HOST = "session_host";
export const CAP_SESSION_END = "session_end";
export const CAP_SESSION_SEAL = "session_seal";
export const CAP_BROWSER_POLICY = "browser_policy";
export const CAP_PROJECT_SIGNINS = "project_signins";
export const CAP_MAC_TOOL = "mac_tool";
export const CAP_AGENTS_MAC = "agents_mac";
/** A Mac that runs agents and lends its own agents its `mac` tool: its iOS simulators, jobs in their worktrees. */
export const CAP_OWN_MAC = "own_mac";
/** The node answers `screen_control` on its phone screens (W804). */
export const CAP_SCREEN_CONTROL = "screen_control";

// ---- browser.rs constants ----
export const RECORDING_PART_BYTES = 512 * 1024;
export const DEFAULT_RETENTION_DAYS = 30;
export const DEFAULT_MAX_GB_PER_PROJECT = 20;
export const SCREEN_WAIT_MINUTES = 30;
export const LIVE_VIDEO_FPS = 60;
export const THUMB_SIDE = 640;
export const THUMB_EVERY_SECS = 20;
export const SCREEN_STEPS_MAX = 64;
export const STEP_ARGS_BYTES = 600;
export const STEP_RESULT_CHARS = 200;
export const IOS_GONE =
  "iOS screens are gone: start an iOS simulator of your own on the agents' Mac with `mac sim start`, then drive it with agent-device as before.";

/** A recording file's name on disk (browser.rs `RecordingFile::file_name`). */
export const RECORDING_FILES = {
  actions: { name: "actions.jsonl", mime: "application/x-ndjson" },
  dom: { name: "dom.jsonl", mime: "application/x-ndjson" },
  video: { name: "video.webm", mime: "video/webm" },
  video_mp4: { name: "video.mp4", mime: "video/mp4" },
} as const;
export type RecordingFileName = keyof typeof RECORDING_FILES;

/** `SessionHost::noun`. */
export const HOST_NOUN: Record<string, string> = {
  browser: "a browser",
  android: "an Android emulator",
  ios: "an iOS simulator",
  desktop: "a desktop",
  mac: "the agents' Mac screen",
};

// ---- the agent's browser-mcp <-> its node, and through the hub ----

/** `BrowserCall`: `{ op, ... }`; the ops' own fields stay open here, each module reads its own. */
export type BrowserCall = { op: string; [field: string]: unknown };

export type BrowserCallFrame = {
  id: string;
  cwd: string;
  call: BrowserCall;
  threadId?: ThreadId;
};

/** Exactly one of `result` and `error`. */
export type BrowserResultFrame = {
  id: string;
  result?: { op: string; [field: string]: unknown };
  error?: McpToolError;
};

export type ScreenStep = { sessionId: BrowserSessionId; step: BrowserAction };

// ---- hub -> node ----
/** `video`: every watcher decodes H.264, so the screen may send it (a JPEG first); `key`: a watcher lost an H.264 frame,
 * so the next is a keyframe; `fps`: the frames a second the watchers take at most (absent: what the screen makes);
 * `relay` false: every watcher has the frames on a peer of its own (`browser_rtc`), so none go on the link. */
export type BrowserWatchFrame = { sessionId: BrowserSessionId; on: boolean; kbps?: number; video?: boolean; key?: boolean; fps?: number; relay?: boolean };
/**
 * An app's peer for a session, made by the hub (`peer`, unique on the hub): its SDP offer for the node to answer, or
 * without one, its close. `input`: the app's key is a person's with operate on the machine, so input on the peer
 * goes to the screen while the person has control.
 */
export type BrowserRtcFrame = { sessionId: BrowserSessionId; peer: string; offer?: string; input?: boolean };
export type BrowserInputFrame = { sessionId: BrowserSessionId; input: BrowserInput };
export type BrowserControlFrame = { sessionId: BrowserSessionId; control: BrowserControlTo; by: string };
/** A node's word that a screen the hub sent it a frame for (`browser_control`, `browser_watch`) isn't there: it ended,
 * or went with a node that stopped or crashed. Sent only to a hub that lists HUB_CAP_BROWSER_GONE. */
export type BrowserGoneFrame = { sessionId: BrowserSessionId };
export type SessionHostFrame = {
  id: string;
  hostKey: string;
  frame: BrowserCallFrame;
  sealed?: string;
  project?: ProjectId;
};
export type SessionStepFrame = { hostKey: string; item: unknown };
export type RelayDialFrame = { hostKey: string; token: string; stream?: "cdp" };
export type SessionEndFrame = { threadId: ThreadId; sessionId: BrowserSessionId };
export type MacCaller = { machineId: MachineId; projectId: ProjectId; taskId?: TaskId; threadId: ThreadId };
/**
 * A simulator's screen, made by the hub for a `mac send` its agent's node marked `sim` (a `mac sim start`): the key
 * the Mac reports it under (a hosted session's) and its session id. The Mac uses it only when the step lends a new
 * simulator.
 */
export type SimScreen = { hostKey: string; sessionId: BrowserSessionId };
/** `sims`: how many simulators the Mac runs at once, as its screens settings say; null, its own default (absent
 * from an older hub). */
/** `phone`: whether agents may borrow the iPhone plugged into the Mac, as its machine page's switch says now. */
export type MacCallFrame = { id: string; caller: MacCaller; sealed: string; screen?: SimScreen; sims?: number | null; phone?: boolean };
/** A person's device control on a phone screen they have control of (`screen_control`). */
export type ScreenControlFrame = { id: string; sessionId: BrowserSessionId; control: ScreenControl; value?: string; by: string };

/** Where a phone screen's device is: what the hub keeps on its session ([`BrowserSession`]'s fields of the same names). */
export type ScreenDevice = {
  /** Which device it is ("iPhone Duo"), without its runtime. */
  model?: string;
  controls: ScreenControl[];
  orientation?: ScreenOrientation;
  fold?: string;
  folds?: string[];
  appearance?: ScreenAppearance;
  /** Dynamic Type's size ("large"). */
  textSize?: string;
};

// ---- node -> hub ----
export type SessionHostResult = { id: string; frame: BrowserResultFrame };
export type MacResultFrame = { id: string; sealed?: string; error?: McpToolError };
/** `screen_control`'s answer: the device after it, and a screenshot's PNG. */
export type ScreenControlResult = {
  id: string;
  device?: ScreenDevice;
  screenshot?: { pngB64: string; width: number; height: number };
  error?: McpToolError;
};
/**
 * A peer's news (`browser_rtc`): the node's SDP answer; `error`, why there is none, or `closed`, that it ended; `input`,
 * that a person's input came on it (at most every RTC_INPUT_EVERY_MS), for the hub's idle clock.
 */
export type BrowserRtcReport = { sessionId: BrowserSessionId; peer: string; answer?: string; error?: string; closed?: boolean; input?: boolean };
export const RTC_INPUT_EVERY_MS = 10_000;


/** The tagged frames, as they go on the link. */
export type HubToNodeFrame =
  | ({ t: "browser_watch" } & BrowserWatchFrame)
  | ({ t: "browser_input" } & BrowserInputFrame)
  | ({ t: "browser_control" } & BrowserControlFrame)
  | ({ t: "session_host" } & SessionHostFrame)
  | ({ t: "session_step" } & SessionStepFrame)
  | ({ t: "relay_dial" } & RelayDialFrame)
  | ({ t: "session_end" } & SessionEndFrame)
  | ({ t: "mac_call" } & MacCallFrame)
  | ({ t: "screen_control" } & ScreenControlFrame)
  | ({ t: "browser_rtc" } & BrowserRtcFrame)
  | { t: string; [field: string]: unknown };

export type NodeToHubFrame =
  | ({ t: "browser_frame" } & BrowserFrame)
  | ({ t: "session_host_result" } & SessionHostResult)
  | ({ t: "mac_result" } & MacResultFrame)
  | ({ t: "screen_control_result" } & ScreenControlResult)
  | ({ t: "browser_rtc" } & BrowserRtcReport)
  | ({ t: "browser_gone" } & BrowserGoneFrame)
  | { t: string; [field: string]: unknown };

// ---- lead calls (lead_calls.rs) the node makes for a session ----
export type BrowserSessionCall = {
  sessionId: BrowserSessionId;
  kind?: SessionKind;
  threadId: ThreadId;
  purpose: string;
  state: BrowserSessionState;
  control?: BrowserControl;
  startedAt: Timestamp;
  endedAt?: Timestamp;
  files?: BrowserRecordingEntry[];
  credentialsFilled?: number;
  /** What the screen's browser downloaded so far, newest last. */
  downloads?: ScreenDownload[];
  note?: string;
  /** A phone screen's device: its controls, orientation, fold and appearance now. */
  device?: ScreenDevice;
};
export type BrowserRecordingPartCall = {
  sessionId: BrowserSessionId;
  file: RecordingFileName;
  offset: number;
  dataB64: string;
};
export type BrowserTakeoverCall = { sessionId: BrowserSessionId; reason: string };
/** `browser_signins_get` (hub/browser/signins.ts): `sealed` (the bot's set, sealed to the asking machine's box key) only when
 * the bot has sign-ins and the vault is open; `held`, why a set the bot has isn't given (the vault is locked). */
export type BrowserSigninsGetCall = { sessionId?: BrowserSessionId };
export type BrowserSigninsGot = { sealTo: string; epoch: number; sealed?: string; held?: string };
/** `browser_signins_put`: `sealed`, the session's set (shared/signins.ts) sealed to the workspace's box key. */
export type BrowserSigninsPutCall = { sessionId?: BrowserSessionId; epoch: number; sealed: string };
/** `stale`: not saved because the bot's sign-ins were forgotten since the session's get (its epoch is old). */
export type BrowserSigninsPut = { saved: boolean; cookies: number; stale?: boolean };
export type SealedForRunner = { runner: MachineId; dataB64: string };
export type SessionRouteCall = { frame: BrowserCallFrame; host?: SessionHost; sealed?: SealedForRunner };
export type SessionRouteResult = {
  runner: MachineId;
  here: boolean;
  answer?: BrowserResultFrame;
  relay?: string;
  sealTo?: string;
  relayOnly?: boolean;
};
export type SessionStepCall = { threadId: ThreadId; item: unknown };
/** `sim`: a step that may lend a screen (`mac sim start`, `mac phone start`), for which the hub makes one; `phone`: the
 * phone's, a screen the Phone tab shows rather than Screens. */
export type MacSendCall = { machineId: MachineId; threadId: ThreadId; sealed: string; sim?: boolean; phone?: boolean };

/** A node's heartbeat fields this area reads (node_link.rs `Heartbeat`, `NodeLoad`). */
export type HeartbeatLoad = {
  cpus: number;
  memTotalBytes?: number;
  hosts?: HostCheck[];
  [field: string]: unknown;
};
