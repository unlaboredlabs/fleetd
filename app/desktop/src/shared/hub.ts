// The hub data the renderer sees: the /app protocol's own shapes, generated from crates/fleetd-contracts.
import type { AppAnalytics, BrowserFrame, ChatDelta, FleetStatus, HubEvent, HubInfoOutput, LiveFrame, ScreenThumb } from "./contracts";

/**
 * A call's input as JSON, at most; the hub has no use for more, and main shouldn't buffer it (ipc.ts checks it). Room
 * for a file's last piece as base64 (transfer.ts's UP_LAST_PIECE_BYTES), well within the 32 MiB a frame may be.
 */
export const MAX_CALL_INPUT_BYTES = 12 * 1024 * 1024;

export type { BrowserFrame, HubEvent, LiveFrame };

const frameBytes = new WeakMap<BrowserFrame, Uint8Array<ArrayBuffer>>();

/** Attaches decoded binary payload bytes (`h264` or `jpeg`) to a `BrowserFrame` so the WebCodecs decoder and perf
 * meter read raw bytes directly without base64 round-tripping on WebRTC frames. */
export function attachFrameBytes(frame: BrowserFrame, bytes: Uint8Array<ArrayBuffer>): BrowserFrame {
  frameBytes.set(frame, bytes);
  return frame;
}

/** The raw binary payload attached to `frame`, when it arrived as binary (WebRTC). */
export const frameBytesOf = (frame: BrowserFrame): Uint8Array<ArrayBuffer> | undefined => frameBytes.get(frame);
/** The answer to `snapshot`: fleetd_status's data, with the event cursor to resume from. */
export type Snapshot = FleetStatus;

/**
 * After a wake (HubState's `waking`), main redials fast for this long, and the screens hold what they showed without an
 * offline word: a tailnet needs a moment to come back, and a reconnect then is about to succeed.
 */
export const WAKE_QUIET_MS = 10_000;

/**
 * A window's (or the web app's page's) first connect, with nothing failed yet, is quiet for this long: no "Connecting
 * to …" line, and what the offline cache held shows plainly, without its "Offline, as of …" word. Most links are up
 * well within it; one still running after it, or one that failed, says so. Only the first connect of a window: a link
 * that drops later says so at once (bar a restart's or a wake's own quiet).
 */
export const CONNECT_QUIET_MS = 3_000;

/** The connection as the UI should present it. The key itself never leaves main. */
export type HubState = { readonly phase: "unpaired"; readonly note?: string | undefined } | PairedState;

/**
 * `key`: which key is in use, in every state for as long as it is: a digest, never the key itself. A key is one
 * member's, so what was written under it is theirs. In a browser, which signs in with a cookie: which sign-in, absent
 * once it isn't this page's. `me`: the member it is, as the workspace said on connecting (its ready frame); absent until
 * then, or on a workspace that doesn't say.
 */
export type PairedState = { readonly key?: string | undefined; readonly me?: string | undefined } & (
  /**
   * `restarting`: when the hub closed the link to restart or stop (close 1001 or 1012), epoch ms; `updatingTo`: the
   * build it restarts into when the close said it updates ("updating to <version>"). Both stay until a link is ready
   * again; absent for any other drop and at launch. `waking`: when the computer woke, its screen unlocked or the
   * network came back and the link that had been live was dialled again, epoch ms, until a link is ready again: the
   * screens keep what they show and say nothing for WAKE_QUIET_MS.
   */
  | {
      readonly phase: "connecting";
      readonly hub: string;
      readonly attempt: number;
      readonly restarting?: number | undefined;
      readonly updatingTo?: string | undefined;
      readonly waking?: number | undefined;
    }
  /**
   * `version`: the hub's fleetd version from its ready frame, absent from hubs before it; `features`: what newer the
   * hub serves, from the same frame (`browser_sessions`: the Agents section's Sessions). Both fresh on each connection.
   */
  | { readonly phase: "live"; readonly analytics?: AppAnalytics; readonly hub: string; readonly protocol: number; readonly version?: string | undefined; readonly features?: readonly string[] | undefined }
  /** `reason`: what went wrong, one sentence without a final period; `fix`: what to do about it. `retryAt` is epoch ms. */
  | {
      readonly phase: "retrying";
      readonly hub: string;
      readonly reason: string;
      readonly fix?: string | undefined;
      readonly retryAt: number;
      readonly restarting?: number | undefined;
      readonly updatingTo?: string | undefined;
      readonly waking?: number | undefined;
    }
  /** The hub refused the key (close 4401 or an auth error). Nothing retries until a new key is saved. */
  | { readonly phase: "refused"; readonly hub: string; readonly message: string }
);

/**
 * fleetd cloud's final word on an address whose workspace was deleted (close 4401 with this reason, on a link open
 * then and on every dial after): the apps stop at once and say so, never "Connecting…" or "refused the key" (S10).
 * While the delete runs, a 1008 "This workspace is being deleted." is a drop like any other.
 */
export const WORKSPACE_DELETED = "This workspace was deleted.";

/**
 * The workspace's final word to someone taken out of it, or who left (the hub's auth/key_rules.ts, fleetd cloud's the
 * same): close 4401 with this reason on an open link, and its refusal of the key on every dial after. No new code mends
 * it, so the apps say whom to ask in place of Pair again.
 */
export const NOT_IN_WORKSPACE = "You're no longer in this workspace.";
/** Whom to ask, after "You're no longer in …": the same words wherever it is said. */
export const ASK_OWNER = "Ask its owner if that’s a mistake.";
export const notInWords = (name: string): string => `You’re no longer in ${name}. ${ASK_OWNER}`;
/** Whether the link ended because its person is no longer in the workspace. */
export const notInWorkspace = (state: HubState | undefined): boolean => state?.phase === "refused" && state.message === NOT_IN_WORKSPACE;
/** Whether the link ended for good, with nothing to pair or sign in to again: the workspace deleted, or its person out of it. */
export const overHere = (state: HubState | undefined): boolean => notInWorkspace(state) || (state?.phase === "refused" && state.message === WORKSPACE_DELETED);

/** The workspace's refusal (`refused`'s message) for a close's reason: its deletion or the person's removal as said, else the key refused. */
export const refusedWords = (reason: string): string =>
  reason.includes(NOT_IN_WORKSPACE.slice(0, -1)) ? NOT_IN_WORKSPACE : reason.includes(WORKSPACE_DELETED.slice(0, -1)) ? WORKSPACE_DELETED : `The workspace refused the key${reason === "" ? "" : ` (${reason})`}.`;

/** HubError's `reason` for a call the link's end cut off as the key was refused: the hub never answered it, and may have done it. */
export const KEY_REFUSED = "key_refused";

export interface HubError {
  /** A hub ErrorCode (`invalid`, `forbidden`, `not_found`, …) or one of the shell's own: `timeout`, `offline`, `disconnected`. */
  readonly code: string;
  readonly message: string;
  readonly fix?: string | undefined;
  /** Which refusal it is, for an app that acts on one (`no_project`); absent from most errors and older hubs. */
  readonly reason?: string | undefined;
}

/**
 * A workspace that doesn't know the tool asked (an older hub or cloud): it answers not_found, "No tool <name>.", which
 * the app takes as "do it the old way", never as the thing asked for being gone.
 */
export const missingTool = (error: HubError): boolean => error.code === "not_found" && error.message.startsWith("No tool");

export type CallOutcome = { readonly ok: true; readonly output: unknown } | { readonly ok: false; readonly error: HubError };
/** `cancelled`: the person stopped it (a file's transfer): nothing to say. */
export type OpenOutcome = { readonly ok: true } | { readonly ok: false; readonly message: string; readonly cancelled?: true };
/** A file saved to the Downloads folder: where it is, and the name it got (a number added when its own was taken). */
export type DownloadOutcome = { readonly ok: true; readonly path: string; readonly name: string } | { readonly ok: false; readonly message: string; readonly cancelled?: true };
/** A file saved where the person picked, and where that is; with no path the save was cancelled, or the browser keeps it. */
export type SaveOutcome = OpenOutcome | { readonly ok: true; readonly path: string; readonly name: string };
export type ConnectOutcome = { readonly ok: true } | { readonly ok: false; readonly message: string };

/** main → renderer, on IPC.hubFrame. After a `state` with phase `live`, a `snapshot` always precedes events. */
export type HubFrame =
  | { readonly t: "state"; readonly state: HubState }
  /**
   * `resumed`: a reconnect's, with the events the old link missed after it, from the last one this window applied:
   * what the window read stays, and those events make stale what they touch.
   */
  | { readonly t: "snapshot"; readonly snapshot: Snapshot; readonly resumed?: true }
  | { readonly t: "event"; readonly event: HubEvent }
  | { readonly t: "live"; readonly frame: LiveFrame }
  /** Streamed text of the subscribed chat's lead message (see hub.chat). */
  | { readonly t: "chat_delta"; readonly delta: ChatDelta }
  /** The watched browser session's newest page (see hub.watch); never kept, only shown. `rtc`: it came on the
   * window's own peer (renderer/screens/sessions/rtc.ts), not from main. */
  | { readonly t: "browser_frame"; readonly frame: BrowserFrame; readonly rtc?: true }
  /** The watched session's machine isn't linked this moment (it, or the hub, restarting): its frames come once it
   * links again, and the next one ends the wait. */
  | { readonly t: "browser_waiting"; readonly sessionId: string; readonly machineId: string }
  /** A screen peer's answer from the session's node (see hub.rtc), or why it has none or no more. */
  | { readonly t: "browser_rtc"; readonly session: string; readonly peer: string; readonly answer?: string; readonly error?: string }
  /** A live screen's picture for the Screens page (see hub.thumbs); never kept on disk. */
  | { readonly t: "screen_thumb"; readonly thumb: ScreenThumb }
  /** A session-level hub error (not an answer to a call). */
  | { readonly t: "error"; readonly error: HubError };

/** A secret ask's submit: the node's fingerprint of what it stored (8 hex characters), never the value. */
export type SecretOutcome = { readonly ok: true; readonly fingerprint: string } | { readonly ok: false; readonly error: HubError };
/**
 * What a folder or file dropped on the window holds for Add project: a folder (whether it is a git checkout, and its
 * GitHub origin as "owner/name"), a link file's GitHub repository, or nothing usable. Never file contents.
 */
export type DropInfo =
  | { readonly kind: "folder"; readonly path: string; readonly git: boolean; readonly repo?: string }
  | { readonly kind: "link"; readonly repo: string }
  | { readonly kind: "other" };

/**
 * Whether this app's person administers the hub: an owner or admin whose device isn't capped below admin. A hub from
 * before people names no person; there it is the key's own admin grant, as Settings asked before: a hub too old to
 * say leaves the app to try, and refuses a change it doesn't allow. False until hub_info answers.
 */
export function administers(info: Pick<HubInfoOutput, "admin" | "me"> | undefined): boolean {
  if (info === undefined) return false;
  if (info.me === undefined) return info.admin !== false;
  return (info.me.role === "owner" || info.me.role === "admin") && info.admin !== false;
}

/**
 * Whether the hub serves a tool: every one but those its hub_info leaves out (fleetd cloud's self-update, restart,
 * doctor, setup and SSH machine add), whose controls the apps hide there. Yes before hub_info answers, and from a hub
 * that leaves nothing out, as every self-run one does.
 */
export const serves = (info: { readonly leftOut?: readonly string[] | undefined } | undefined, tool: string): boolean => info?.leftOut?.includes(tool) !== true;

/** What the apps show a member beside a bot's safety settings, which only the workspace's owners and admins change. */
export const BOT_ADMIN_ONLY = "Only admins can change this.";

/**
 * Whether a person in `role` is held off a bot's safety settings (approvals, who merges, max agents, its card, its
 * automations, deleting it): a member, and anyone while the workspace hasn't said yet (undefined), so a member never
 * sees them flash on. A workspace from before people, which answers with no person (null), holds no one off.
 */
export const botLocked = (role: string | null | undefined): boolean => role !== null && role !== "owner" && role !== "admin";
