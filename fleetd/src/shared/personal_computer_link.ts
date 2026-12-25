// Dedicated WebSocket link protocol (`/personal/link`), Ed25519 upgrade proof and desktop-app <-> child IPC shapes
// for a person's own computer. Kept completely separate from `/node/link` and machine tables so a personal computer
// never touches machine placement, counts, updates, limits or health.
import { verifyEd25519 } from "./upgrade_proof.ts";
import type {
  PcActiveWork,
  PcMacPermission,
  PcScreenActOp,
  PcScreenInputKind,
  PersonalComputerPlatform,
  PersonalComputerScreenAction,
} from "./personal_computer.ts";

/** Dedicated WebSocket route for personal computers (separate from `/node/link`). */
export const PC_LINK_PATH = "/personal/link";

/** Current wire protocol version for `/personal/link`. */
export const PC_PROTOCOL = 1;

/** Heartbeat cadence and dead-link timeout in seconds. */
export const PC_HEARTBEAT_INTERVAL_SECS = 15;
export const PC_HEARTBEAT_TIMEOUT_SECS = 45;

/** WebSocket close codes on `/personal/link`. */
export const PC_CLOSE = {
  /** Frame failed to decode or arrived out of order. */
  BAD_FRAME: 4000,
  /** Bad signature or unknown key. Retrying will not help. */
  UNAUTHORIZED: 4001,
  /** The computer's switch was turned off or its owner left the workspace. Wipe local key and stop. */
  REVOKED: 4002,
  /** A newer connection for the same computerId took over. */
  REPLACED: 4003,
  /** Protocol version mismatch. */
  PROTOCOL_MISMATCH: 4004,
  /** No frame received within PC_HEARTBEAT_TIMEOUT_SECS. */
  HEARTBEAT_TIMEOUT: 4008,
  /** Server restarting; reconnect quickly. */
  RESTART: 1012,
} as const;

/** Distinct context string so a personal-computer proof can never verify as a node-link proof or a hello challenge. */
export const PC_UPGRADE_PROOF_CONTEXT = "fleetd personal computer link upgrade v1";

export const PC_UPGRADE_PROOF_HEADERS = {
  computerId: "x-fleetd-pc-id",
  pubKey: "x-fleetd-pc-key",
  at: "x-fleetd-pc-at",
  host: "x-fleetd-pc-host",
  path: "x-fleetd-pc-path",
  sig: "x-fleetd-pc-sig",
} as const;

export type PcUpgradeProof = {
  computerId: string;
  pubKey: string;
  at: number;
  host: string;
  path: string;
  sig: string;
};

export type PcUpgradeProofCheck = { ok: true } | { ok: false; why: string };

export const pcUpgradeProofMessage = (p: Omit<PcUpgradeProof, "pubKey" | "sig">) =>
  [PC_UPGRADE_PROOF_CONTEXT, p.host, p.path, p.computerId, String(p.at)].join("\n");

export const isPcUpgradeProofMessage = (text: string) => text.startsWith(PC_UPGRADE_PROOF_CONTEXT);

export function makePcUpgradeProof(input: {
  url: string;
  computerId: string;
  pubKey: string;
  now: number;
  sign: (message: string) => string;
}): Record<string, string> {
  const { host, pathname: path } = new URL(input.url);
  const at = Math.floor(input.now);
  const sig = input.sign(pcUpgradeProofMessage({ computerId: input.computerId, at, host, path }));
  const h = PC_UPGRADE_PROOF_HEADERS;
  return {
    [h.computerId]: input.computerId,
    [h.pubKey]: input.pubKey,
    [h.at]: String(at),
    [h.host]: host,
    [h.path]: path,
    [h.sig]: sig,
  };
}

export function readPcUpgradeProof(headers: Headers): PcUpgradeProof | undefined {
  const h = PC_UPGRADE_PROOF_HEADERS;
  const [computerId, pubKey, at, host, path, sig] = [
    h.computerId,
    h.pubKey,
    h.at,
    h.host,
    h.path,
    h.sig,
  ].map((n) => headers.get(n) ?? "");
  if (!computerId || !pubKey || !host || !path || !sig || !/^\d{1,16}$/.test(at!)) return undefined;
  return { computerId: computerId!, pubKey: pubKey!, at: Number(at), host: host!, path: path!, sig: sig! };
}

export function verifyPcUpgradeProof(
  proof: PcUpgradeProof,
  expected: { host: string; path: string; now: number; skewMs?: number; pubKey?: string },
): PcUpgradeProofCheck {
  if (proof.host !== expected.host || proof.path !== expected.path) {
    return { ok: false, why: "upgrade proof host or path mismatch" };
  }
  const skewMs = expected.skewMs ?? 60_000;
  if (Math.abs(expected.now - proof.at) > skewMs) {
    return { ok: false, why: "upgrade proof timestamp out of range" };
  }
  if (expected.pubKey !== undefined && proof.pubKey !== expected.pubKey) {
    return { ok: false, why: "upgrade proof public key mismatch" };
  }
  const valid = verifyEd25519(proof.pubKey, pcUpgradeProofMessage(proof), proof.sig);
  return valid ? { ok: true } : { ok: false, why: "upgrade proof signature invalid" };
}

/** Hub / cloud -> personal computer frames over `/personal/link`. */
export type PcHubFrame =
  | { t: "challenge"; nonce: string }
  | { t: "welcome"; computerId: string; name: string; hubId: string; protocol: number }
  | { t: "hb"; at: string }
  | { t: "pc_run"; id: string; runId: string; botTitle: string; command: string; cwd?: string; timeoutSec: number }
  | { t: "pc_read_file"; id: string; botTitle: string; path: string; offset?: number; limit?: number }
  | { t: "pc_write_file"; id: string; botTitle: string; path: string; content: string; append?: boolean }
  | { t: "pc_fetch_file"; id: string; botTitle: string; botKey?: string; transferId?: string; path: string; offset: number; length: number }
  | { t: "pc_stop"; id: string; runId?: string; byPerson?: boolean }
  | { t: "pc_screenshot"; id: string; runId: string; botTitle: string; app?: string; windowTitle?: string; maxWidth?: number }
  | {
      t: "pc_screen_tree";
      id: string;
      runId: string;
      botTitle: string;
      app?: string;
      windowTitle?: string;
      root?: string;
      interactiveOnly?: boolean;
      maxDepth?: number;
      maxNodes?: number;
    }
  | {
      t: "pc_screen_act";
      id: string;
      runId: string;
      botTitle: string;
      ref: string;
      act: PcScreenActOp;
      text?: string;
      replace?: boolean;
      option?: string;
      direction?: "up" | "down" | "left" | "right";
      amount?: number;
    }
  | {
      t: "pc_screen_input";
      id: string;
      runId: string;
      botTitle: string;
      inputKind: PcScreenInputKind;
      app?: string;
      windowTitle?: string;
      x?: number;
      y?: number;
      toX?: number;
      toY?: number;
      button?: "left" | "right" | "middle";
      deltaX?: number;
      deltaY?: number;
      key?: string;
      text?: string;
    };

/** Personal computer -> hub / cloud frames over `/personal/link`. */
export type PcClientFrame =
  | {
      t: "hello";
      computerId: string;
      pubKey: string;
      sig: string;
      name: string;
      platform: PersonalComputerPlatform;
      protocol: number;
    }
  | { t: "hb"; at: string }
  | { t: "bye"; revoke?: boolean }
  | { t: "pc_status"; active: PcActiveWork | null }
  | {
      t: "pc_run_result";
      id: string;
      runId: string;
      stdout: string;
      stderr: string;
      exitCode: number | null;
      timedOut: boolean;
      truncated: boolean;
      stoppedByPerson?: boolean;
      error?: string;
    }
  | {
      t: "pc_read_file_result";
      id: string;
      content?: string;
      bytesRead?: number;
      totalBytes?: number;
      truncated?: boolean;
      nextOffset?: number;
      binary?: boolean;
      error?: string;
    }
  | {
      t: "pc_write_file_result";
      id: string;
      path?: string;
      bytesWritten?: number;
      error?: string;
    }
  | {
      t: "pc_fetch_file_result";
      id: string;
      name?: string;
      bytes?: number;
      offset?: number;
      dataB64?: string;
      sha256?: string;
      stoppedByPerson?: boolean;
      stoppedByLead?: boolean;
      error?: string;
    }
  | {
      t: "pc_stop_result";
      id: string;
      stopped: boolean;
    }
  | {
      t: "pc_screenshot_result";
      id: string;
      runId: string;
      jpegB64?: string;
      width?: number;
      height?: number;
      imageWidth?: number;
      imageHeight?: number;
      app?: string;
      bundleId?: string;
      windowTitle?: string;
      windowBounds?: { x: number; y: number; width: number; height: number };
      coordinateSpace?: "logical_points";
      missingPermissions?: PcMacPermission[];
      stoppedByPerson?: boolean;
      stoppedByLead?: boolean;
      error?: string;
    }
  | {
      t: "pc_screen_tree_result";
      id: string;
      runId: string;
      snapshotId?: string;
      app?: string;
      bundleId?: string;
      pid?: number;
      windowTitle?: string;
      nodeCount?: number;
      truncated?: boolean;
      tree?: Record<string, unknown>;
      apps?: Record<string, unknown>[];
      missingPermissions?: PcMacPermission[];
      stoppedByPerson?: boolean;
      stoppedByLead?: boolean;
      error?: string;
    }
  | {
      t: "pc_screen_act_result";
      id: string;
      runId: string;
      ok?: boolean;
      ref?: string;
      act?: PcScreenActOp;
      action?: string;
      role?: string;
      label?: string;
      app?: string;
      background?: boolean;
      option?: string;
      missingPermissions?: PcMacPermission[];
      stoppedByPerson?: boolean;
      stoppedByLead?: boolean;
      error?: string;
    }
  | {
      t: "pc_screen_input_result";
      id: string;
      runId: string;
      ok?: boolean;
      inputKind?: PcScreenInputKind;
      held?: boolean;
      missingPermissions?: PcMacPermission[];
      stoppedByPerson?: boolean;
      stoppedByLead?: boolean;
      error?: string;
    };

/** Desktop app -> child process configuration, delivered only over IPC (never argv or env). */
export type PcChildConfig = {
  /** Workspace HTTP(S) or WS(S) base URL (the child derives `ws(s)://.../personal/link`). */
  hubUrl: string;
  computerId: string;
  name: string;
  platform: PersonalComputerPlatform;
  /** Dedicated small folder for this computer's local state (e.g. offline pending revokes), separate from `~/.fleetd/node` and `~/.fleetd/hub`. */
  dataDir: string;
  /** Raw 32-byte Ed25519 private seed, base64, unsealed in memory from the app's keychain/safeStorage. */
  privateKeyB64: string;
  /** Raw 32-byte Ed25519 public key, base64. */
  pubKey: string;
  /** Parent (desktop app) PID for belt-and-suspenders exit detection alongside IPC close. */
  parentPid: number;
  /** Optional path to the macOS screen helper binary (`Contents/Helpers/fleetd-mac-screen`). */
  macScreenHelperPath?: string;
  /** Optional bundle identifier of the desktop app (`sh.fleetd.app`) so the screen helper leaves fleetd alone even in dev runs. */
  selfBundleId?: string;
  /** Optional per-helper client tag stamped into `FLEETD_PC_CLIENT_ID` so the desktop app can sweep runs if the helper freezes. */
  clientId?: string;
};

/** Messages sent from the desktop app main process to the personal-computer child process. */
export type PcAppToChild =
  | { t: "start"; config: PcChildConfig }
  | { t: "stop_work"; runId?: string }
  | { t: "shutdown"; revoke?: boolean };

/** Messages sent from the personal-computer child process back to the desktop app main process. */
export type PcChildToApp =
  | { t: "ready" }
  | { t: "state"; connected: boolean; runs: PcActiveWork[]; error?: string }
  | { t: "revoked"; reason: string }
  /** The person stopped these bots' commands, and something they started may still be running. */
  | { t: "may_remain"; botTitle: string }
  | { t: "permission_needed"; missing: PcMacPermission[]; botTitle: string; action: PersonalComputerScreenAction };

/** Builds the `/personal/link` WebSocket URL from a workspace's HTTP(S) or WS(S) base URL. */
export function personalLinkUrl(hubUrl: string): string {
  const url = new URL(hubUrl);
  url.protocol = url.protocol === "https:" || url.protocol === "wss:" ? "wss:" : "ws:";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}${PC_LINK_PATH}`;
  url.search = "";
  url.hash = "";
  return url.toString();
}
