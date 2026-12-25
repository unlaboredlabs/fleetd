// "Let bots use this computer" — desktop main process controller.
//
// Owns:
//  - Per-workspace switch state (off by default) and sealed Ed25519 private key in <fleetdDir>/personal-computer/
//    (completely separate from <fleetdDir>/hub, <fleetdDir>/node, and <fleetdDir>/bin so it coexists cleanly with a
//    computer that already runs a hub or is enrolled as a machine).
//  - Spawning the pure-Node personal-computer child out of app.asar via Electron's utilityProcess.fork (so it works
//    with Electron's runAsNode=false / onlyLoadAppFromAsar=true fuses and needs no separate binary download, macOS
//    codesign, or quarantine handling), delivering the unsealed private seed strictly over IPC (never argv or env).
//  - One Registration per turn of the switch, which owns all of the above, and one way to end it (#end).
//  - Offline-safe Off and Stop: turning off or clicking Stop takes effect immediately locally (killing active work or
//    the child, wiping the local key on Off, clearing the active indicator at once), queuing hub revocation until online.
//  - Crash safety: an unexpected child exit immediately clears any active run so no stale indicator is ever left behind.
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { killClientRuns, type Ended } from "../../../../fleetd/src/personal_computer/exec.ts";
import { addPendingRevoke, readPendingRevokes } from "../../../../fleetd/src/personal_computer/key.ts";
import type { PcActiveWork, PersonalComputerPlatform as PcWirePlatform } from "../../../../fleetd/src/shared/personal_computer.ts";
import type { PcAppToChild, PcChildConfig, PcChildToApp } from "../../../../fleetd/src/shared/personal_computer_link.ts";
import type { CallOutcome } from "../shared/hub";
import type { HubId } from "../shared/hubs";
import type { MacPersonalPermissionKind, MacPersonalPermissionPrompt, PersonalComputerInputMode } from "../shared/macPersonalScreen";
import { hubOrigin } from "../shared/pairing";
import {
  emptyPersonalComputerSnapshot,
  personalComputerRuns,
  type PersonalComputerActionResult,
  type PersonalComputerActive,
  type PersonalComputerNotice,
  type PersonalComputerRun,
  type PersonalComputerSnapshot,
  type PersonalComputerStatus,
} from "../shared/personalComputer";
import type { CredentialEnv } from "./hub/credentials";

export type { PcActiveWork, PcAppToChild, PcChildConfig, PcChildToApp, PcWirePlatform };

const REVOKE_TIMEOUT_MS = 4_000;
const STOP_GRACE_MS = 1_500;
const SHUTDOWN_GRACE_MS = 1_500;
const STATE_FILE = "state.json";
const REVOKE_FILE = "pending-revokes.json";

/** Running child handle; abstracted so unit tests and Electron utilityProcess.fork share the exact same state machine. */
export interface PersonalComputerChild {
  readonly pid?: number | undefined;
  /** Asks the helper to stop that one run without tearing down the link; works offline. */
  stopWork(runId: string): void;
  /** Sends shutdown over IPC, then ensures the child exits (with `immediate` for synchronous app will-quit). */
  shutdown(opts?: { readonly revoke?: boolean; readonly immediate?: boolean }): void;
  onMessage(listener: (message: PcChildToApp) => void): () => void;
  onExit(listener: (code: number) => void): () => void;
}

/** Minimal surface of Electron's UtilityProcess (or an equivalent Node IPC child) for spawning the bundled child. */
export interface UtilityProcessLike {
  readonly pid?: number | undefined;
  postMessage(message: unknown): void;
  kill(): unknown;
  on(event: "message", listener: (message: unknown) => void): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
}

export type KeySeal = NonNullable<CredentialEnv["crypto"]>;

/** What this app holds of a workspace: HubService in the app, a fake in tests. It outlives the workspace's removal. */
export interface PersonalComputerWorkspace {
  url(): string | null;
  /** The key it is paired with: one person's. */
  keyed(): { readonly key: string } | null;
  state(): { readonly phase: string };
  call(request: { tool: string; input: Record<string, string>; timeoutMs?: number }): Promise<CallOutcome>;
}

export interface PersonalComputerPorts {
  /** Base folder (<fleetdDir>/personal-computer), isolated from hub/node/bin. */
  readonly dir: string;
  readonly platform: NodeJS.Platform;
  readonly computerName: () => string;
  readonly now: () => number;
  /** The OS's encryption, or null where this app must not touch it (hub/os.ts): the key is then a 0600 file. */
  readonly seal: KeySeal | null;
  /** The workspace in this slot now; undefined once it is removed. */
  workspace(hub: HubId): PersonalComputerWorkspace | undefined;
  spawnChild(config: PcChildConfig): PersonalComputerChild;
  /** Optional resolver for the packaged macOS screen helper (`Contents/Helpers/fleetd-mac-screen`). */
  readonly macScreenHelperPath?: () => string | undefined;
  /** Desktop app bundle ID forwarded to the macOS screen helper so it leaves fleetd alone even in dev runs. */
  readonly selfBundleId?: string;
  /** Sweeps any remaining OS processes tagged with a helper's `clientId` (defaults to `killClientRuns`). */
  readonly sweepClientRuns?: (clientId: string) => Promise<Ended>;
  /** Something these stopped bots started may still be running: tells the person, whether or not a window is open. */
  readonly mayRemain?: (bot: string) => void;
  /** Override grace windows in tests. */
  readonly stopGraceMs?: number;
  readonly shutdownGraceMs?: number;
}

/**
 * Resolves the universal `fleetd-mac-screen` binary shipped inside `fleetd.app/Contents/Helpers/fleetd-mac-screen`
 * (or overridden via `FLEETD_MAC_SCREEN_HELPER` for local development).
 */
export function resolvePackagedMacScreenHelperPath(resourcesPath: string | undefined = process.resourcesPath): string | undefined {
  const envPath = process.env["FLEETD_MAC_SCREEN_HELPER"];
  if (typeof envPath === "string" && envPath !== "" && fs.existsSync(envPath)) return envPath;
  if (typeof resourcesPath !== "string" || resourcesPath === "") return undefined;
  const candidate = path.join(resourcesPath, "..", "Helpers", "fleetd-mac-screen");
  return fs.existsSync(candidate) ? candidate : undefined;
}

/** A computer id to turn off at the workspace at `origin`, whichever slot that workspace is in by then. */
interface PendingRevoke {
  readonly origin: string;
  readonly computerId: string;
}

/**
 * One turn of the switch, from the click to its end: it alone holds the workspace it was made for, its key, its helper
 * and what runs there. Whatever ends it goes through #end, and a late answer or message for one that has ended finds
 * it is no longer the current one. Turning on again makes a new one, never revives an old one.
 */
interface Registration {
  readonly hub: HubId;
  readonly origin: string;
  /** The pairing it was made under (pairingOf): the switch is that person's yes, nobody else's. */
  readonly pairing: string | null;
  /** The workspace it was made on, still callable just after the workspace leaves the app (a sign-out). */
  readonly workspace: PersonalComputerWorkspace;
  readonly pubKey: string;
  readonly privateKeyB64: string;
  /** Known once the workspace has answered; until then `answer` is that call. */
  computerId?: string;
  answer?: Promise<unknown>;
  helper?: { readonly child: PersonalComputerChild; readonly clientId: string; readonly unsubscribe: () => void } | undefined;
  /** The helper's own link, the one bots come in on; undefined until it first says. */
  connected?: boolean | undefined;
  runs: readonly PersonalComputerRun[];
  /** Runs the person stopped that the helper still reports, with their bots. */
  readonly stopping: Map<string, string>;
  /** Whether the helper has said anything since the last Stop. */
  heard: boolean;
  stopTimer?: ReturnType<typeof setTimeout> | undefined;
  crashed?: string | undefined;
  notice?: PersonalComputerNotice | undefined;
}

/** A switch that is on, in state.json by hub id; its sealed key is beside it. */
interface StoredWorkspace {
  readonly origin: string;
  readonly pairing: string | null;
  readonly computerId: string;
  readonly pubKey: string;
}

/** Generates a fresh Ed25519 keypair in raw 32-byte base64 form matching `fleetd/src/shared/personal_computer_link.ts`. */
export function generatePersonalComputerKeyPair(): { readonly pubKey: string; readonly privateKeyB64: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  // DER SPKI for Ed25519 ends with the 32-byte raw public key; DER PKCS8 ends with the 32-byte raw seed.
  const spki = publicKey.export({ type: "spki", format: "der" });
  const pkcs8 = privateKey.export({ type: "pkcs8", format: "der" });
  const pubRaw = spki.subarray(spki.length - 32);
  const privRaw = pkcs8.subarray(pkcs8.length - 32);
  return { pubKey: pubRaw.toString("base64"), privateKeyB64: privRaw.toString("base64") };
}

const writeJsonPrivate = (file: string, data: unknown): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.new`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
};

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
  } catch {
    return null;
  }
};

const safeHubFile = (hub: HubId): string => hub.replace(/[^a-zA-Z0-9_-]/gu, "_");

export const workspaceDataDir = (baseDir: string, hub: HubId): string => path.join(baseDir, `ws-${safeHubFile(hub)}`);

const saveSealedKey = (dir: string, hub: HubId, privateKeyB64: string, seal: KeySeal | null): void => {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const bin = path.join(dir, `key-${safeHubFile(hub)}.bin`);
  const plain = path.join(dir, `key-${safeHubFile(hub)}.json`);
  if (seal !== null) {
    const tmp = `${bin}.new`;
    fs.writeFileSync(tmp, seal.encrypt(privateKeyB64), { mode: 0o600 });
    fs.renameSync(tmp, bin);
    try {
      fs.unlinkSync(plain);
    } catch {
      // Nothing to clean up.
    }
    return;
  }
  writeJsonPrivate(plain, { version: 1, key: privateKeyB64 });
  try {
    fs.unlinkSync(bin);
  } catch {
    // Nothing to clean up.
  }
};

const loadSealedKey = (dir: string, hub: HubId, seal: KeySeal | null): string | null => {
  const bin = path.join(dir, `key-${safeHubFile(hub)}.bin`);
  if (seal !== null && fs.existsSync(bin)) {
    try {
      // The OS store turns an emptied file into an empty key, without an error: that is no key.
      return seal.decrypt(fs.readFileSync(bin)) || null;
    } catch {
      return null;
    }
  }
  const plain = path.join(dir, `key-${safeHubFile(hub)}.json`);
  const parsed = readJson(plain);
  if (typeof parsed !== "object" || parsed === null) return null;
  const key = (parsed as Record<string, unknown>)["key"];
  return typeof key === "string" && key.length > 0 ? key : null;
};

/** Whether the key is gone. One that can't be deleted, as in a folder that turned read-only, is emptied where it is. */
const deleteSealedKey = (dir: string, hub: HubId): boolean => {
  let gone = true;
  for (const ext of ["bin", "json"]) {
    const file = path.join(dir, `key-${safeHubFile(hub)}.${ext}`);
    try {
      fs.rmSync(file, { force: true });
    } catch {
      try {
        fs.truncateSync(file);
      } catch {
        gone = false;
      }
    }
  }
  return gone;
};

/** Notes an Off in the workspace's own folder, beside what its helper notes there; `start` reads it. Whether it was saved. */
const recordOff = (dir: string, hub: HubId, computerId: string): boolean => {
  try {
    addPendingRevoke(workspaceDataDir(dir, hub), computerId);
    return true;
  } catch {
    return false;
  }
};

const isInputMode = (value: unknown): value is PersonalComputerInputMode =>
  value === "command" || value === "screen" || value === "pointer_keys";

const isMacPermission = (value: unknown): value is MacPersonalPermissionKind =>
  value === "accessibility" || value === "screen_recording";

/** Parses and validates a child IPC message (`PcChildToApp`). */
export const parseChildMessage = (raw: unknown): PcChildToApp | null => {
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as Record<string, unknown>;
  switch (o["t"]) {
    case "ready":
      return { t: "ready" };
    case "state": {
      const { connected, runs } = o;
      if (typeof connected !== "boolean" || !Array.isArray(runs)) return null;
      const validRun = (run: Record<string, unknown> | null) =>
        ["runId", "botTitle", "summary", "startedAt"].every((k) => typeof run?.[k] === "string") &&
        (run?.["inputMode"] === undefined || isInputMode(run["inputMode"]));
      return (runs as Array<Record<string, unknown> | null>).every(validRun) ? { t: "state", connected, runs: runs as PcActiveWork[] } : null;
    }
    case "revoked": {
      const reason = typeof o["reason"] === "string" && o["reason"] !== "" ? o["reason"] : "Revoked by workspace";
      return { t: "revoked", reason };
    }
    case "may_remain":
      return typeof o["botTitle"] === "string" ? { t: "may_remain", botTitle: o["botTitle"] } : null;
    case "permission_needed": {
      const { missing, botTitle, action } = o;
      if (!Array.isArray(missing) || typeof botTitle !== "string" || typeof action !== "string") return null;
      const perms = missing.filter(isMacPermission);
      if (perms.length === 0) return null;
      if (action !== "screenshot" && action !== "screen_tree" && action !== "screen_act" && action !== "screen_input") return null;
      return { t: "permission_needed", missing: perms, botTitle, action };
    }
    default:
      return null;
  }
};

/**
 * Spawns the personal-computer child via Electron's `utilityProcess.fork` (or an equivalent fork in tests), delivering
 * `config` (including `privateKeyB64`) strictly over IPC — never argv or env.
 */
export const spawnUtilityPersonalComputerChild = (
  forkChild: () => UtilityProcessLike,
  config: PcChildConfig,
  options?: { readonly shutdownGraceMs?: number },
): PersonalComputerChild => {
  const proc = forkChild();
  const messageListeners = new Set<(message: PcChildToApp) => void>();
  const exitListeners = new Set<(code: number) => void>();
  let exited = false;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

  const forceKill = (): void => {
    try {
      proc.kill();
    } catch {
      // Already exited.
    }
    if (proc.pid !== undefined && proc.pid > 1) {
      try {
        process.kill(proc.pid, "SIGKILL");
      } catch {
        // Already exited (ESRCH) or inaccessible.
      }
    }
  };

  proc.on("message", (raw) => {
    const parsed = parseChildMessage(raw);
    if (parsed !== null) {
      for (const listener of messageListeners) listener(parsed);
    }
  });

  proc.on("exit", (code) => {
    if (exited) return;
    exited = true;
    if (forceKillTimer !== undefined) {
      clearTimeout(forceKillTimer);
      forceKillTimer = undefined;
    }
    for (const listener of exitListeners) listener(code);
  });

  const post = (msg: PcAppToChild): void => {
    if (exited) return;
    try {
      proc.postMessage(msg);
    } catch {
      // Child already closed its port.
    }
  };

  // Deliver start config strictly over IPC (queued by Electron's utilityProcess until the child starts listening).
  post({ t: "start", config });

  return {
    pid: proc.pid,
    stopWork: (runId) => {
      post({ t: "stop_work", runId });
    },
    shutdown: (opts) => {
      if (exited) return;
      post(opts?.revoke === true ? { t: "shutdown", revoke: true } : { t: "shutdown" });
      if (opts?.immediate === true) {
        if (forceKillTimer !== undefined) {
          clearTimeout(forceKillTimer);
          forceKillTimer = undefined;
        }
        forceKill();
        return;
      }
      if (forceKillTimer === undefined) {
        forceKillTimer = setTimeout(() => {
          if (!exited) forceKill();
        }, options?.shutdownGraceMs ?? SHUTDOWN_GRACE_MS);
        forceKillTimer.unref();
      }
    },
    onMessage: (listener) => {
      messageListeners.add(listener);
      return () => messageListeners.delete(listener);
    },
    onExit: (listener) => {
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
  };
};

const originOf = (workspace: PersonalComputerWorkspace | undefined): string | null => {
  const url = workspace?.url() ?? null;
  const origin = url === null ? null : hubOrigin(url);
  return origin?.ok === true ? origin.origin : null;
};

/** Which pairing the app holds of a workspace, as its key's hash: pairing again, as anyone, gives another. */
const pairingOf = (workspace: PersonalComputerWorkspace | undefined): string | null => {
  const key = workspace?.keyed()?.key;
  return key === undefined ? null : createHash("sha256").update(key).digest("base64url");
};

const OFF: PersonalComputerStatus = { kind: "off" };

export class PersonalComputerManager {
  readonly #ports: PersonalComputerPorts;
  /** The current registration of each workspace whose switch is on; none means off. */
  readonly #current = new Map<HubId, Registration>();
  /** Why the switch is off, for a workspace where turning it on failed. */
  readonly #failed = new Map<HubId, PersonalComputerStatus>();
  /** What may still be running after a Stop, by the workspace it was for: it stays said, Off or not, until the switch is turned on again. */
  readonly #remains = new Map<HubId, { readonly origin: string; readonly bots: ReadonlySet<string>; readonly at: string }>();
  #revokes: PendingRevoke[] = [];
  /** Helpers told to end that aren't gone yet: a quit waits for them. */
  readonly #ending = new Set<Promise<void>>();
  readonly #changeListeners = new Set<(hub: HubId, snapshot: PersonalComputerSnapshot) => void>();
  readonly #activeListeners = new Set<(active: PersonalComputerActive) => void>();
  readonly #permissionListeners = new Set<() => void>();
  /** What a bot last asked macOS's permissions for, until the app window takes it: there may be none open. */
  #permissionPrompt: { readonly reg: Registration; readonly prompt: MacPersonalPermissionPrompt } | undefined;
  #disposed: Promise<void> | undefined;

  constructor(ports: PersonalComputerPorts) {
    this.#ports = ports;
    const revokes = readJson(path.join(ports.dir, REVOKE_FILE)) as { items?: unknown } | null;
    if (Array.isArray(revokes?.items)) {
      this.#revokes = (revokes.items as Array<Partial<PendingRevoke> | null>).flatMap((item) =>
        typeof item?.origin === "string" && typeof item.computerId === "string" ? [{ origin: item.origin, computerId: item.computerId }] : [],
      );
    }
  }

  /** Throws when the disk refuses: only turning on needs to know. */
  #saveState(): void {
    const workspaces = Object.fromEntries(
      [...this.#current.values()].flatMap(({ hub, origin, pairing, computerId, pubKey }) => (computerId === undefined ? [] : [[hub, { origin, pairing, computerId, pubKey } satisfies StoredWorkspace]])),
    );
    writeJsonPrivate(path.join(this.#ports.dir, STATE_FILE), { version: 1, workspaces });
  }

  /** For what ended: whether it was saved. */
  #saveStateQuietly(): boolean {
    try {
      this.#saveState();
      return true;
    } catch {
      return false;
    }
  }

  #saveRevokes(): void {
    try {
      writeJsonPrivate(path.join(this.#ports.dir, REVOKE_FILE), { version: 1, items: this.#revokes });
    } catch {
      // Kept in memory: the next connection still sends them.
    }
  }

  #shownRuns(reg: Registration): readonly PersonalComputerRun[] {
    return reg.runs.filter((run) => !reg.stopping.has(run.runId));
  }

  #status(hub: HubId): PersonalComputerStatus {
    const reg = this.#current.get(hub);
    if (reg === undefined) return this.#failed.get(hub) ?? OFF;
    if (reg.crashed !== undefined) return { kind: "error", on: true, message: reg.crashed };
    if (reg.connected === undefined) return { kind: "starting" };
    const runs = this.#shownRuns(reg);
    if (!reg.connected) return { kind: "offline", runs };
    return runs.length > 0 ? { kind: "in_use", runs } : { kind: "idle" };
  }

  /** Active runs across all workspaces (drives menu bar/tray and quiet in-window line). */
  active(): PersonalComputerActive {
    return { runs: [...this.#current.values()].flatMap((reg) => this.#shownRuns(reg)) };
  }

  /** Current snapshot for one workspace. */
  snapshot(hub: HubId): PersonalComputerSnapshot {
    const remains = this.#remains.get(hub);
    const notice: PersonalComputerNotice | undefined =
      remains !== undefined && remains.origin === originOf(this.#ports.workspace(hub))
        ? { kind: "stopped", bot: [...remains.bots].join(" and "), at: remains.at, mayRemain: true }
        : this.#current.get(hub)?.notice;
    return { hub, status: this.#status(hub), ...(notice === undefined ? {} : { notice }), computerName: this.#ports.computerName() };
  }

  onChange(listener: (hub: HubId, snapshot: PersonalComputerSnapshot) => void): () => void {
    this.#changeListeners.add(listener);
    return () => this.#changeListeners.delete(listener);
  }

  onActiveChange(listener: (active: PersonalComputerActive) => void): () => void {
    this.#activeListeners.add(listener);
    return () => this.#activeListeners.delete(listener);
  }

  onPermissionNeeded(listener: () => void): () => void {
    this.#permissionListeners.add(listener);
    return () => this.#permissionListeners.delete(listener);
  }

  /** The permissions a bot still waits for, handed out once; null when its switch went off meanwhile. */
  takePermissionPrompt(): MacPersonalPermissionPrompt | null {
    const held = this.#permissionPrompt;
    this.#permissionPrompt = undefined;
    return held !== undefined && this.#current.get(held.reg.hub) === held.reg ? held.prompt : null;
  }

  #emit(hub: HubId): void {
    const snap = this.snapshot(hub);
    for (const listener of this.#changeListeners) listener(hub, snap);
    const active = this.active();
    for (const listener of this.#activeListeners) listener(active);
  }

  #wirePlatform(): PcWirePlatform | null {
    if (this.#ports.platform === "darwin") return "macos";
    if (this.#ports.platform === "linux") return "linux";
    return null;
  }

  /** Starts helpers for workspaces that already had the switch on, and ends those whose workspace or key is gone. */
  start(): Promise<void> {
    const state = readJson(path.join(this.#ports.dir, STATE_FILE)) as { workspaces?: Record<string, Partial<StoredWorkspace> | null> } | null;
    for (const [hub, saved] of Object.entries(state?.workspaces ?? {})) {
      if (this.#disposed !== undefined || this.#current.has(hub)) continue;
      if (typeof saved?.origin !== "string" || typeof saved.computerId !== "string" || typeof saved.pubKey !== "string") continue;
      const { origin, computerId, pubKey } = saved;
      const workspace = this.#ports.workspace(hub);
      const privateKeyB64 = loadSealedKey(this.#ports.dir, hub, this.#ports.seal);
      const turnedOff = readPendingRevokes(workspaceDataDir(this.#ports.dir, hub)).includes(computerId);
      if (turnedOff || workspace === undefined || originOf(workspace) !== origin || pairingOf(workspace) !== saved.pairing || privateKeyB64 === null) {
        deleteSealedKey(this.#ports.dir, hub);
        this.#revoke({ origin, computerId }, workspace);
        continue;
      }
      const reg: Registration = { hub, origin, pairing: saved.pairing, workspace, computerId, pubKey, privateKeyB64, runs: [], stopping: new Map(), heard: false };
      this.#current.set(hub, reg);
      this.#startHelper(reg);
    }
    this.#saveStateQuietly();
    return Promise.resolve();
  }

  /** A workspace connection became live: turns off there what couldn't be turned off before. */
  async onHubLive(hub: HubId): Promise<void> {
    await this.#flushRevokes(this.#ports.workspace(hub));
  }

  /** Workspaces were added, removed or paired again: a registration ends when its own workspace left its slot, or its pairing did. */
  onHubsChanged(): void {
    for (const reg of [...this.#current.values()]) {
      const workspace = this.#ports.workspace(reg.hub);
      if (originOf(workspace) !== reg.origin) this.#end(reg);
      else if (pairingOf(workspace) !== reg.pairing) this.#end(reg, { why: { kind: "error", on: false, quiet: true, message: "This workspace was connected again, so this was turned off." } });
    }
  }

  /** Queued on disk before it is sent, so neither a dead link nor a quit loses it. */
  #revoke(item: PendingRevoke, workspace: PersonalComputerWorkspace | undefined): void {
    this.#revokes = [...this.#revokes, item];
    this.#saveRevokes();
    void this.#flushRevokes(workspace);
  }

  async #flushRevokes(workspace: PersonalComputerWorkspace | undefined): Promise<void> {
    const origin = originOf(workspace);
    if (workspace === undefined || origin === null || workspace.state().phase !== "live") return;
    await Promise.all(
      this.#revokes
        .filter((item) => item.origin === origin)
        .map(async (item) => {
          const out = await workspace.call({ tool: "personal_computer_disable", input: { computerId: item.computerId }, timeoutMs: REVOKE_TIMEOUT_MS }).catch(() => null);
          if (out === null || (!out.ok && out.error.code !== "not_found" && out.error.code !== "unknown_tool")) return;
          this.#revokes = this.#revokes.filter((i) => i !== item);
          this.#saveRevokes();
        }),
    );
  }

  /**
   * The one way a registration ends: Off, On again, its workspace removed, replaced or paired again, revoked there, or a turn-on that
   * failed. At once here, online or not; then the workspace is told, unless it is the one that said so (`told`).
   */
  #end(reg: Registration, opts: { readonly why?: PersonalComputerStatus; readonly told?: boolean } = {}): void {
    if (this.#current.get(reg.hub) !== reg) return;
    this.#current.delete(reg.hub);
    if (opts.why !== undefined) this.#failed.set(reg.hub, opts.why);
    const told = opts.told === true;
    void this.#endHelper(reg, { revoke: !told });
    // Any one of these keeps it off after a restart.
    const keyGone = deleteSealedKey(this.#ports.dir, reg.hub);
    const saved = this.#saveStateQuietly() || keyGone || reg.computerId === undefined || recordOff(this.#ports.dir, reg.hub, reg.computerId);
    if (!saved && !told) {
      const message = "This is off now, but fleetd couldn't save that on this computer. If fleetd restarts before it reaches your workspace, this turns on again.";
      this.#failed.set(reg.hub, { kind: "error", on: false, message });
    }
    this.#emit(reg.hub);
    if (reg.computerId !== undefined && !told) this.#revoke({ origin: reg.origin, computerId: reg.computerId }, reg.workspace);
  }

  #startHelper(reg: Registration): void {
    const platform = this.#wirePlatform();
    if (platform === null || reg.computerId === undefined) return;
    const { hub, origin, computerId, pubKey, privateKeyB64 } = reg;
    const dataDir = workspaceDataDir(this.#ports.dir, hub);
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const clientId = randomUUID();
    const helperPath = platform === "macos" ? this.#ports.macScreenHelperPath?.() : undefined;
    const child = this.#ports.spawnChild({
      hubUrl: origin,
      computerId,
      name: this.#ports.computerName(),
      platform,
      dataDir,
      privateKeyB64,
      pubKey,
      parentPid: process.pid,
      clientId,
      ...(helperPath !== undefined ? { macScreenHelperPath: helperPath } : {}),
      ...(platform === "macos" && this.#ports.selfBundleId !== undefined ? { selfBundleId: this.#ports.selfBundleId } : {}),
    });
    const offs = [child.onMessage((message) => this.#onHelperMessage(reg, message)), child.onExit((code) => this.#onHelperExit(reg, code))];
    // Heard to its end, as Off drops the helper at once and Stop may take longer.
    child.onMessage((message) => {
      if (message.t === "may_remain") this.#mayRemain(reg, [message.botTitle]);
    });
    reg.helper = { child, clientId, unsubscribe: () => offs.forEach((off) => off()) };
    reg.connected = undefined;
    this.#emit(hub);
  }

  #mayRemain({ hub, origin }: Registration, bots: readonly string[]): void {
    const before = this.#remains.get(hub);
    const all = new Set([...(before?.origin === origin ? before.bots : []), ...bots]);
    this.#remains.set(hub, { origin, bots: all, at: new Date(this.#ports.now()).toISOString() });
    this.#ports.mayRemain?.([...new Set(bots)].join(" and "));
    if (this.#disposed === undefined) this.#emit(hub);
  }

  /** Takes the helper off its registration: nothing it says is heard any more, and no run is left on the sign. */
  #dropHelper(reg: Registration): Registration["helper"] {
    const { helper } = reg;
    clearTimeout(reg.stopTimer);
    helper?.unsubscribe();
    reg.helper = undefined;
    reg.runs = [];
    reg.stopping.clear();
    return helper;
  }

  /** Ends the helper and every command it started, killing both if it doesn't answer; settles once they are gone. */
  #endHelper(reg: Registration, shutdown: { readonly revoke?: boolean; readonly immediate?: boolean }): Promise<void> {
    const bots = reg.runs.map((run) => run.bot);
    const helper = this.#dropHelper(reg);
    if (helper === undefined) return Promise.resolve();
    const gone = new Promise<void>((resolve) => {
      const done = (code?: number) => {
        clearTimeout(timer);
        off();
        void (code === 0 ? Promise.resolve() : this.#sweep(reg, helper.clientId, bots)).then(resolve);
      };
      const timer = setTimeout(done, (this.#ports.shutdownGraceMs ?? SHUTDOWN_GRACE_MS) + 100);
      const off = helper.child.onExit(done);
      helper.child.shutdown(shutdown);
    }).finally(() => this.#ending.delete(gone));
    this.#ending.add(gone);
    return gone;
  }

  /** Ends what a helper that died left running of `bots`. */
  async #sweep(reg: Registration, clientId: string, bots: readonly string[]): Promise<void> {
    const ended = await (this.#ports.sweepClientRuns ?? killClientRuns)(clientId).catch(() => undefined);
    if (ended?.sure !== true && bots.length > 0) this.#mayRemain(reg, bots);
  }

  #onHelperMessage(reg: Registration, message: PcChildToApp): void {
    if (message.t === "revoked") {
      this.#end(reg, { told: true });
      return;
    }
    if (message.t === "permission_needed") {
      this.#permissionPrompt = { reg, prompt: { missing: message.missing, botTitle: message.botTitle, action: message.action } };
      for (const listener of this.#permissionListeners) listener();
      return;
    }
    if (message.t !== "state") return;
    reg.heard = true;
    reg.connected = message.connected;
    reg.runs = message.runs.map((run) => ({
      runId: run.runId,
      hub: reg.hub,
      bot: run.botTitle,
      command: run.summary,
      startedAt: run.startedAt,
      ...(run.inputMode !== undefined ? { inputMode: run.inputMode } : {}),
    }));
    for (const runId of reg.stopping.keys()) if (!reg.runs.some((run) => run.runId === runId)) reg.stopping.delete(runId);
    if (this.#shownRuns(reg).length > 0) reg.notice = undefined;
    this.#emit(reg.hub);
  }

  /** Crash safety: never leave an active sign, or a command nobody watches, behind when the helper dies. */
  #onHelperExit(reg: Registration, code: number): void {
    const bots = reg.runs.map((run) => run.bot);
    const helper = this.#dropHelper(reg);
    if (helper !== undefined) void this.#sweep(reg, helper.clientId, bots);
    reg.crashed = `The background helper stopped${code === 0 ? "" : ` unexpectedly (exit ${String(code)})`}. Turn it off and back on to reconnect.`;
    this.#emit(reg.hub);
  }

  /** Turns "Let bots use this computer" ON for `hub` after the person confirms the sheet. */
  async enable(hub: HubId): Promise<PersonalComputerActionResult> {
    const refuse = (message: string, quiet = false): PersonalComputerActionResult => {
      const why: PersonalComputerStatus = { kind: "error", on: false, message, ...(quiet ? { quiet } : {}) };
      const reg = this.#current.get(hub);
      if (reg !== undefined) this.#end(reg, { why });
      else {
        this.#failed.set(hub, why);
        this.#emit(hub);
      }
      return { ok: false, message, snapshot: this.snapshot(hub) };
    };

    const platform = this.#wirePlatform();
    if (platform === null) return refuse("This setting is available on macOS and Linux.");
    const workspace = this.#ports.workspace(hub);
    const origin = originOf(workspace);
    if (this.#disposed !== undefined || workspace === undefined || origin === null || workspace.state().phase !== "live") {
      return refuse("You're offline. Connect to your workspace to turn this on.", true);
    }

    const before = this.#current.get(hub);
    if (before !== undefined) this.#end(before);
    this.#failed.delete(hub);
    this.#remains.delete(hub);
    const reg: Registration = { hub, origin, pairing: pairingOf(workspace), workspace, ...generatePersonalComputerKeyPair(), runs: [], stopping: new Map(), heard: false };
    this.#current.set(hub, reg);
    this.#emit(hub);

    const answer = workspace
      .call({ tool: "personal_computer_enable", input: { name: this.#ports.computerName(), platform, pubKey: reg.pubKey } })
      .catch((err: unknown): CallOutcome => ({ ok: false, error: { code: "failed", message: err instanceof Error ? err.message : String(err) } }));
    reg.answer = answer;
    const out = await answer;
    const id = out.ok ? (out.output as { computer?: { computerId?: unknown } } | null)?.computer?.computerId : undefined;
    if (typeof id === "string" && id !== "") reg.computerId = id;

    if (this.#current.get(hub) !== reg) {
      // It ended while the workspace was answering: what the workspace just registered is turned off again.
      if (reg.computerId !== undefined) this.#revoke({ origin, computerId: reg.computerId }, workspace);
      return { ok: true, snapshot: this.snapshot(hub) };
    }
    if (!out.ok) {
      return refuse(
        out.error.code === "unknown_tool"
          ? "Update your workspace to let bots use this computer."
          : out.error.fix
            ? `${out.error.message} ${out.error.fix}`
            : out.error.message,
      );
    }
    if (reg.computerId === undefined) {
      return refuse("The workspace didn't return an id for this computer. Update your workspace and try again.");
    }
    try {
      saveSealedKey(this.#ports.dir, hub, reg.privateKeyB64, this.#ports.seal);
      this.#saveState();
    } catch (err) {
      console.error("couldn't save this computer's key:", err instanceof Error ? err.message : err);
      return refuse("Couldn't turn this on: fleetd couldn't save its key on this computer. Check that the disk isn't full and that fleetd can write to its folder.");
    }
    try {
      this.#startHelper(reg);
    } catch (err) {
      console.error("couldn't start this computer's helper:", err instanceof Error ? err.message : err);
      return refuse("Couldn't turn this on: its background helper didn't start. Quit fleetd, open it again and try once more.");
    }
    return { ok: true, snapshot: this.snapshot(hub) };
  }

  /** Turns "Let bots use this computer" OFF at once, online or offline. */
  disable(hub: HubId): Promise<PersonalComputerActionResult> {
    this.#failed.delete(hub);
    const reg = this.#current.get(hub);
    if (reg === undefined) this.#emit(hub);
    else this.#end(reg);
    return Promise.resolve({ ok: true, snapshot: this.snapshot(hub) });
  }

  /**
   * Stops the one run the person was shown, online or offline. If it has ended since, there is nothing to stop: the
   * click never carries over to what runs by then. It leaves the sign at once, and comes back if it survived.
   */
  stop(hub: HubId, runId: string): Promise<PersonalComputerActionResult> {
    const reg = this.#current.get(hub);
    const run = reg === undefined ? undefined : this.#shownRuns(reg).find((r) => r.runId === runId);
    if (reg?.helper !== undefined && reg.computerId !== undefined && run !== undefined) {
      reg.stopping.set(runId, run.bot);
      reg.heard = false;
      reg.helper.child.stopWork(runId);
      clearTimeout(reg.stopTimer);
      reg.stopTimer = setTimeout(() => this.#afterStop(reg), this.#ports.stopGraceMs ?? STOP_GRACE_MS);
      reg.stopTimer.unref();
      // The workspace tells the lead who stopped it; never waited on.
      if (reg.workspace.state().phase === "live") {
        void reg.workspace.call({ tool: "personal_computer_stop", input: { computerId: reg.computerId, runId }, timeoutMs: REVOKE_TIMEOUT_MS }).catch(() => undefined);
      }
      reg.notice = { kind: "stopped", bot: [...new Set(reg.stopping.values())].join(" and "), at: new Date(this.#ports.now()).toISOString() };
      this.#emit(hub);
    }
    return Promise.resolve({ ok: true, snapshot: this.snapshot(hub) });
  }

  /**
   * A helper answers a Stop at once, before it kills anything. One that has said nothing is frozen: nobody can stop or
   * watch what it runs, so it dies with all of it and a new one starts. Else a run it still reports is shown again.
   */
  #afterStop(reg: Registration): void {
    if (reg.heard) {
      reg.stopping.clear();
      this.#emit(reg.hub);
      return;
    }
    void this.#endHelper(reg, { immediate: true });
    this.#startHelper(reg);
  }

  /** Whether quitting now would leave something behind: a helper, or a turn-on the workspace hasn't answered. */
  hasLiveChildren(): boolean {
    return this.#ending.size > 0 || [...this.#current.values()].some((reg) => reg.helper !== undefined || reg.computerId === undefined);
  }

  /** The app quits: ends every helper and its commands, and leaves the switches as they were for the next start. */
  dispose(): Promise<void> {
    if (this.#disposed !== undefined) return this.#disposed;
    const regs = [...this.#current.values()];
    const ending = [...this.#ending];
    this.#current.clear();
    const grace = new Promise<void>((resolve) => setTimeout(resolve, this.#ports.shutdownGraceMs ?? SHUTDOWN_GRACE_MS).unref());
    this.#disposed = Promise.all([
      ...ending,
      ...regs.map((reg) => (reg.computerId === undefined ? Promise.race([reg.answer, grace]) : this.#endHelper(reg, {}))),
    ]).then(() => undefined);
    for (const reg of regs) this.#emit(reg.hub);
    return this.#disposed;
  }
}

export type FixturePersonalComputerScenario =
  | "off"
  | "idle"
  | "in_use"
  | "in_use_two"
  | "in_use_pointer_keys"
  | "stopped"
  | "stopped_unsure"
  | "off_unsure"
  | "offline"
  | "offline_in_use"
  | "off_again"
  | "error";

export interface PersonalComputerController {
  snapshot(hub: HubId): PersonalComputerSnapshot;
  active(): PersonalComputerActive;
  enable(hub: HubId): Promise<PersonalComputerActionResult>;
  disable(hub: HubId): Promise<PersonalComputerActionResult>;
  stop(hub: HubId, runId: string): Promise<PersonalComputerActionResult>;
  onChange(listener: (hub: HubId, snapshot: PersonalComputerSnapshot) => void): () => void;
  onActiveChange(listener: (active: PersonalComputerActive) => void): () => void;
  onPermissionNeeded(listener: () => void): () => void;
  takePermissionPrompt(): MacPersonalPermissionPrompt | null;
  start(): Promise<void>;
  onHubLive(hub: HubId): Promise<void>;
  onHubsChanged(): void;
  hasLiveChildren(): boolean;
  dispose(): Promise<void>;
  /** Fixture-only helper for QA & real-app screenshots; never present on live managers. */
  setScenario?(hub: HubId, scenario: FixturePersonalComputerScenario): void;
  /** Fixture-only helper to open the macOS permissions walkthrough during QA. */
  emitPermissionNeeded?(prompt: MacPersonalPermissionPrompt): void;
}

/**
 * Sample-data controller for non-release fixture runs (FLEETD_FIXTURE): lets QA and real-app screenshots walk through
 * every switch state deterministically without spawning child processes or contacting a hub.
 */
export function createFixturePersonalComputer(computerName = "MacBook Pro", nowIso?: string): PersonalComputerController {
  const snapshots = new Map<HubId, PersonalComputerSnapshot>();
  const changeListeners = new Set<(hub: HubId, snapshot: PersonalComputerSnapshot) => void>();
  const activeListeners = new Set<(active: PersonalComputerActive) => void>();
  const permissionListeners = new Set<() => void>();
  let permissionPrompt: MacPersonalPermissionPrompt | null = null;
  const parsedNow = nowIso === undefined ? Number.NaN : Date.parse(nowIso);
  const baseMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
  const ago = (minutes: number) => new Date(baseMs - minutes * 60_000).toISOString();

  const get = (hub: HubId): PersonalComputerSnapshot => snapshots.get(hub) ?? emptyPersonalComputerSnapshot(hub, computerName);

  const active = (): PersonalComputerActive => ({ runs: [...snapshots.values()].flatMap((snap) => personalComputerRuns(snap.status)) });

  const set = (hub: HubId, next: PersonalComputerSnapshot): PersonalComputerSnapshot => {
    snapshots.set(hub, next);
    for (const l of changeListeners) l(hub, next);
    const act = active();
    for (const l of activeListeners) l(act);
    return next;
  };

  const setScenario = (hub: HubId, scenario: FixturePersonalComputerScenario): void => {
    const activeRun: PersonalComputerRun = { runId: "run_live", hub, bot: "Fleetd", command: "rg -n \"personal_computer\" app/desktop/src", startedAt: ago(0) };
    const second: PersonalComputerRun = { runId: "run_second", hub, bot: "Personal", command: "find ~/Documents -name '*.pdf' -newer notes.md", startedAt: ago(0) };
    switch (scenario) {
      case "off":
        set(hub, { hub, status: { kind: "off" }, computerName });
        break;
      case "idle":
        set(hub, { hub, status: { kind: "idle" }, computerName });
        break;
      case "in_use":
        set(hub, { hub, status: { kind: "in_use", runs: [activeRun] }, computerName });
        break;
      case "in_use_two":
        set(hub, { hub, status: { kind: "in_use", runs: [activeRun, second] }, computerName });
        break;
      case "in_use_pointer_keys":
        set(hub, {
          hub,
          status: {
            kind: "in_use",
            runs: [
              {
                runId: "run_pointer",
                hub,
                bot: "Fleetd",
                command: "Click in Figma",
                startedAt: ago(0),
                inputMode: "pointer_keys",
              },
            ],
          },
          computerName,
        });
        break;
      case "stopped":
      case "stopped_unsure":
      case "off_unsure":
        set(hub, {
          hub,
          status: { kind: scenario === "off_unsure" ? "off" : "idle" },
          notice: { kind: "stopped", bot: "Fleetd", at: ago(0), ...(scenario === "stopped" ? {} : { mayRemain: true }) },
          computerName,
        });
        break;
      case "offline":
        set(hub, { hub, status: { kind: "offline", runs: [] }, computerName });
        break;
      case "offline_in_use":
        set(hub, { hub, status: { kind: "offline", runs: [activeRun] }, computerName });
        break;
      case "off_again":
        set(hub, { hub, status: { kind: "off" }, computerName });
        break;
      case "error":
        set(hub, {
          hub,
          status: {
            kind: "error",
            on: false,
            message: "You're offline. Connect to your workspace to turn this on.",
            quiet: true,
          },
          computerName,
        });
        break;
    }
  };

  return {
    snapshot: get,
    active,
    enable: (hub) => {
      const next = set(hub, { hub, status: { kind: "idle" }, computerName });
      return Promise.resolve({ ok: true, snapshot: next });
    },
    disable: (hub) => {
      const next = set(hub, { hub, status: { kind: "off" }, computerName });
      return Promise.resolve({ ok: true, snapshot: next });
    },
    stop: (hub, runId) => {
      const { status } = get(hub);
      const shown = personalComputerRuns(status);
      const run = shown.find((r) => r.runId === runId);
      if (run === undefined) return Promise.resolve({ ok: true, snapshot: get(hub) });
      const runs = shown.filter((r) => r !== run);
      const next = set(hub, {
        hub,
        status: status.kind === "offline" ? { kind: "offline", runs } : runs.length > 0 ? { kind: "in_use", runs } : { kind: "idle" },
        notice: { kind: "stopped", bot: run.bot, at: ago(0) },
        computerName,
      });
      return Promise.resolve({ ok: true, snapshot: next });
    },
    onChange: (l) => {
      changeListeners.add(l);
      return () => changeListeners.delete(l);
    },
    onActiveChange: (l) => {
      activeListeners.add(l);
      return () => activeListeners.delete(l);
    },
    onPermissionNeeded: (l) => {
      permissionListeners.add(l);
      return () => permissionListeners.delete(l);
    },
    takePermissionPrompt: () => {
      const held = permissionPrompt;
      permissionPrompt = null;
      return held;
    },
    start: () => Promise.resolve(),
    onHubLive: () => Promise.resolve(),
    onHubsChanged: () => undefined,
    hasLiveChildren: () => false,
    dispose: () => {
      snapshots.clear();
      return Promise.resolve();
    },
    setScenario,
    emitPermissionNeeded: (prompt) => {
      permissionPrompt = prompt;
      for (const l of permissionListeners) l();
    },
  };
}
