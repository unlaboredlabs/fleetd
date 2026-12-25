// Pure-Node `/personal/link` WebSocket client for a person's own computer.
// Connects with Ed25519 challenge-response (and upgrade proof when the injected WebSocket supports custom headers),
// executes commands and file operations in the person's real `$HOME`, tracks live active work,
// and honors Stop and switch-off immediately (even while offline).
import { randomUUID } from "node:crypto";
import {
  PC_REFUSE,
  pcActionSummary,
  pcCharCountLabel,
  pcScreenInputBannerSummary,
  type PcActiveWork,
  type PcInputMode,
  type PcMacPermission,
  type PersonalComputerScreenAction,
} from "../shared/personal_computer.ts";
import {
  isPcUpgradeProofMessage,
  makePcUpgradeProof,
  PC_CLOSE,
  PC_HEARTBEAT_INTERVAL_SECS,
  PC_HEARTBEAT_TIMEOUT_SECS,
  PC_PROTOCOL,
  type PcChildConfig,
  type PcClientFrame,
  type PcHubFrame,
  personalLinkUrl,
} from "../shared/personal_computer_link.ts";
import {
  fetchPersonalFileChunk,
  findRunPids,
  killClientRuns,
  killRunTree,
  readPersonalFile,
  runPersonalCommand,
  type RunningPersonalCommand,
  writePersonalFile,
} from "./exec.ts";
import { addPendingRevoke, signPersonalComputerMessage } from "./key.ts";
import { MacScreenController, type PcScreenHubFrame, resultTypeForFrame } from "./mac_screen.ts";

/** Later than this, a bot's next action is a new try, not the one the person stopped. */
const TELL_STOP_MS = 30_000;

/** Minimal WebSocket interface compatible with both `ws` (Electron/Node) and WHATWG `WebSocket` (Bun/Node). */
export interface PcWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener?(type: string, listener: (event: unknown) => void): void;
  on?(type: string, listener: (...args: unknown[]) => void): void;
}

export type PcWebSocketCtor = new (
  url: string,
  options?: { headers?: Record<string, string> },
) => PcWebSocketLike;

export type PersonalComputerClientOptions = {
  /** Custom WebSocket constructor (e.g. `ws` in Electron so upgrade-proof headers are sent). Defaults to globalThis.WebSocket. */
  WebSocket?: PcWebSocketCtor;
  homeDir?: string;
  heartbeatMs?: number;
  silenceMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  /** Optional macOS screen controller override (used by tests to inject a stub helper transport). */
  macScreen?: MacScreenController;
  /** Override idle release timeout for held mouse buttons / keys (ms). Default 30_000. */
  heldIdleMs?: number;
  onState?: (state: { connected: boolean; runs: PcActiveWork[]; error?: string }) => void;
  onRevoked?: (reason: string) => void;
  /** After a Stop by the person: something these bots started may still be running. */
  onMayRemain?: (botTitle: string) => void;
  onPermissionNeeded?: (info: {
    missing: PcMacPermission[];
    botTitle: string;
    action: PersonalComputerScreenAction;
  }) => void;
};

type ActiveRun = {
  runId: string;
  botTitle: string;
  summary: string;
  startedAt: string;
  inputMode?: PcInputMode;
  stop: RunningPersonalCommand["stop"];
  done: Promise<void>;
  stoppedByPerson: boolean;
  stoppedByLead: boolean;
  /** Whether the person was told that something of it may still be running. */
  mayRemain?: boolean;
};

type ActiveFileOp = {
  key: string;
  runId: string;
  botTitle: string;
  summary: string;
  startedAt: string;
  isFetch?: boolean;
  timer?: ReturnType<typeof setTimeout>;
};

const WS_OPEN = 1;

/** Runs a command once `before` is over, unless it was stopped by then. */
function runAfter(before: Promise<unknown>, run: () => RunningPersonalCommand): RunningPersonalCommand {
  let stopped = false;
  let running: RunningPersonalCommand | undefined;
  return {
    promise: before.then(() => {
      if (stopped) return { stdout: "", stderr: "", exitCode: null, timedOut: false, truncated: false };
      running = run();
      return running.promise;
    }),
    stop: async (byPerson) => {
      stopped = true;
      return running?.stop(byPerson) ?? { found: false, sure: true };
    },
  };
}

function attachSocketListeners(
  ws: PcWebSocketLike,
  handlers: {
    open: () => void;
    message: (data: string) => void;
    close: (code: number, reason: string) => void;
    error: (err: unknown) => void;
  },
): void {
  const decodeData = (raw: unknown): string => {
    if (typeof raw === "string") return raw;
    if (Buffer.isBuffer(raw)) return raw.toString("utf8");
    if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
    if (ArrayBuffer.isView(raw)) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("utf8");
    return String(raw ?? "");
  };

  if (typeof ws.on === "function") {
    ws.on("open", () => handlers.open());
    ws.on("message", (data: unknown) => handlers.message(decodeData(data)));
    ws.on("close", (code: unknown, reason: unknown) => {
      const codeNum = typeof code === "number" ? code : 1006;
      const reasonStr = decodeData(reason);
      handlers.close(codeNum, reasonStr);
    });
    ws.on("error", (err: unknown) => handlers.error(err));
    return;
  }

  if (typeof ws.addEventListener === "function") {
    ws.addEventListener("open", () => handlers.open());
    ws.addEventListener("message", (ev: unknown) => {
      const data = (ev as { data?: unknown })?.data;
      handlers.message(decodeData(data));
    });
    ws.addEventListener("close", (ev: unknown) => {
      const closeEv = ev as { code?: number; reason?: string } | undefined;
      handlers.close(closeEv?.code ?? 1006, closeEv?.reason ?? "");
    });
    ws.addEventListener("error", (ev: unknown) => handlers.error(ev));
  }
}

function openWebSocket(
  Ctor: PcWebSocketCtor,
  url: string,
  headers: Record<string, string>,
): PcWebSocketLike {
  try {
    return new Ctor(url, { headers });
  } catch {
    // Standard WHATWG WebSocket rejects an object as the 2nd argument (`protocols`); challenge-response still authenticates.
    return new (Ctor as unknown as new (u: string) => PcWebSocketLike)(url);
  }
}

export class PersonalComputerClient {
  private readonly wsCtor: PcWebSocketCtor;
  private readonly heartbeatMs: number;
  private readonly silenceMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;

  private ws: PcWebSocketLike | undefined;
  private connected = false;
  private stopped = false;
  private revoked = false;
  private attempt = 0;
  private hbTimer: ReturnType<typeof setInterval> | undefined;
  private silenceTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly activeFileOps = new Map<string, ActiveFileOp>();
  private readonly stoppedFetches = new Map<string, { byPerson: boolean }>();
  private readonly pendingStoppedRuns = new Map<string, { id: string; runId: string }>();
  /** Every Stop of everything so far, settled once their sweeps are over. */
  private sweeps: Promise<unknown> = Promise.resolve();
  private readonly clientId: string;
  private macScreen: MacScreenController | undefined;
  /** The key or button a bot holds down between actions, under the id of the action that began it. */
  private heldInputMeta: { runId: string; botTitle: string; startedAt: string; target?: string } | undefined;
  /** The bot whose held key or button the person's Stop let go of between two actions: its next one, if soon, says so. */
  private untoldStop: { botTitle: string; until: number } | undefined;
  private lastScreenTarget: string | undefined;

  constructor(
    private readonly config: PcChildConfig,
    private readonly opts: PersonalComputerClientOptions = {},
  ) {
    const ctor = opts.WebSocket ?? (globalThis.WebSocket as unknown as PcWebSocketCtor | undefined);
    if (!ctor) {
      throw new Error("No WebSocket implementation available for personal computer client.");
    }
    this.wsCtor = ctor;
    this.clientId = config.clientId && config.clientId.length > 0 ? config.clientId : randomUUID();
    this.heartbeatMs = opts.heartbeatMs ?? PC_HEARTBEAT_INTERVAL_SECS * 1000;
    this.silenceMs = opts.silenceMs ?? PC_HEARTBEAT_TIMEOUT_SECS * 1000;
    this.reconnectBaseMs = opts.reconnectBaseMs ?? 250;
    this.reconnectMaxMs = opts.reconnectMaxMs ?? 5_000;
    this.macScreen = opts.macScreen;
  }

  private getMacScreen(): MacScreenController {
    if (!this.macScreen) {
      this.macScreen = new MacScreenController({
        platform: this.config.platform,
        computerName: this.config.name,
        ...(this.config.macScreenHelperPath !== undefined ? { helperPath: this.config.macScreenHelperPath } : {}),
        ...(this.config.parentPid > 1 ? { selfPid: this.config.parentPid } : {}),
        ...(this.config.selfBundleId !== undefined ? { selfBundleId: this.config.selfBundleId } : {}),
        ...(this.opts.heldIdleMs !== undefined ? { heldIdleMs: this.opts.heldIdleMs } : {}),
        onPermissionNeeded: (missing, botTitle, action) => {
          this.opts.onPermissionNeeded?.({ missing, botTitle, action });
        },
        onHeldReleased: () => {
          this.heldInputMeta = undefined;
          this.publishState();
        },
      });
    }
    return this.macScreen;
  }

  start(): void {
    if (this.stopped) return;
    this.connect();
  }

  /** Stops active work on this computer immediately (works even offline), killing detached descendants, sweeping tagged leftovers, and releasing held keys/buttons. */
  async stopWork(runId?: string, byPerson = true): Promise<boolean> {
    const targets: ActiveRun[] = [];
    if (runId) {
      const one = this.activeRuns.get(runId);
      if (one) targets.push(one);
    } else {
      targets.push(...this.activeRuns.values());
    }
    for (const run of targets) {
      if (byPerson) run.stoppedByPerson = true;
      else run.stoppedByLead = true;
    }
    // Answers the desktop app before anything is killed: a helper that stays silent after a Stop is frozen.
    // Not when shutting down: the app may be gone, and a write to it must not end this before the commands are dead.
    if (byPerson && !this.stopped) this.publishState();
    let stoppedFileOp = false;
    for (const [key, op] of [...this.activeFileOps]) {
      if (runId && key !== runId && op.runId !== runId) continue;
      if (op.isFetch) {
        this.recordStoppedFetch(key, byPerson);
      }
      this.clearActiveFileOp(key);
      stoppedFileOp = true;
    }
    // All at once first: what may be one's or another's is nobody else's then. It also ends what earlier commands left.
    // A command accepted meanwhile starts after it, as it could not always be told from what must end.
    // So does the Stop of the only command running: what may be its own or an ended one's is no other's.
    const only = runId !== undefined && targets.length === 1 && this.activeRuns.size === 1;
    const sweep = runId === undefined || only ? killClientRuns(this.clientId).catch(() => undefined) : undefined;
    this.sweeps = Promise.all([this.sweeps, sweep]);
    const unsure: ActiveRun[] = [];
    const ending = targets.map(async (run) => {
      const ended = await run.stop(byPerson).catch(() => undefined);
      const sure = ended?.sure === true || (ended?.unclear === true && (await sweep)?.sure === true);
      if (!sure) unsure.push(run);
    });
    // Keys and buttons go up now, not once the commands are over.
    const holds = runId === undefined || this.heldInputMeta?.runId === runId;
    // A bot with something running hears of the Stop from that.
    const holder = byPerson && holds ? this.heldInputMeta?.botTitle : undefined;
    if (holder !== undefined && !targets.some((run) => run.botTitle === holder)) {
      this.untoldStop = { botTitle: holder, until: Date.now() + TELL_STOP_MS };
    }
    const letGo = holds ? this.macScreen?.releaseHeld().catch(() => false) : undefined;
    await Promise.all(ending);
    // Before the commands are over: one that can't be ended may stay for long. Once, though the workspace may pass on the same Stop.
    const untold = byPerson ? unsure.filter((run) => run.mayRemain !== true) : [];
    for (const run of untold) run.mayRemain = true;
    if (untold.length > 0) this.opts.onMayRemain?.([...new Set(untold.map((run) => run.botTitle))].join(" and "));
    await Promise.all(targets.map((run) => run.done.catch(() => {})));
    let releasedScreen = (await letGo) ?? false;
    if (this.macScreen && (runId === undefined || (targets.length === 0 && !holds))) {
      releasedScreen = (await this.macScreen.stop(runId, byPerson).catch(() => false)) || releasedScreen;
    }
    if (!this.macScreen?.hasHeldInput()) {
      this.heldInputMeta = undefined;
    }
    // Sweep any processes still carrying this run's mark (e.g. a leftover child spawned by an earlier command).
    let swept = (await sweep)?.found ?? false;
    if (runId && findRunPids(runId).length > 0) {
      swept = true;
      await killRunTree(undefined, runId).catch(() => {});
    }
    if (targets.length > 0 || swept || stoppedFileOp || releasedScreen) {
      this.publishState();
      return true;
    }
    return false;
  }

  /** Turns off or cleanly stops this child: kills all running work at once, releases any held keys/buttons, optionally revokes on hub or queues offline revoke. */
  async shutdown(revoke = false): Promise<void> {
    if (this.stopped && (!revoke || this.revoked)) return;
    this.stopped = true;
    if (revoke) this.revoked = true;
    this.clearTimers();

    // Kill every running command + detached descendants and release held input first, never waiting on the network.
    await this.stopWork();
    if (this.macScreen) {
      await this.macScreen.shutdown().catch(() => {});
    }
    this.heldInputMeta = undefined;

    const ws = this.ws;
    const wasConnected = this.connected && ws !== undefined && ws.readyState === WS_OPEN;
    this.connected = false;
    this.ws = undefined;

    if (revoke) {
      if (wasConnected && ws) {
        try {
          ws.send(JSON.stringify({ t: "bye", revoke: true } satisfies PcClientFrame));
        } catch {}
      } else {
        try {
          addPendingRevoke(this.config.dataDir, this.config.computerId);
        } catch {}
      }
    } else if (wasConnected && ws) {
      try {
        ws.send(JSON.stringify({ t: "bye" } satisfies PcClientFrame));
      } catch {}
    }

    if (ws) {
      try {
        ws.close(1000, revoke ? "switch turned off" : "shutting down");
      } catch {}
    }
    this.opts.onState?.({ connected: false, runs: [] });
  }

  private recordStoppedFetch(key: string, byPerson: boolean): void {
    if (this.stoppedFetches.size >= 256 && !this.stoppedFetches.has(key)) {
      const oldest = this.stoppedFetches.keys().next().value;
      if (oldest !== undefined) this.stoppedFetches.delete(oldest);
    }
    this.stoppedFetches.set(key, { byPerson });
  }

  private clearActiveFileOp(key: string): void {
    const existing = this.activeFileOps.get(key);
    if (existing?.timer) {
      clearTimeout(existing.timer);
    }
    this.activeFileOps.delete(key);
  }

  private clearAllActiveFileOps(): void {
    for (const op of this.activeFileOps.values()) {
      if (op.timer) clearTimeout(op.timer);
    }
    this.activeFileOps.clear();
  }

  private clearTimers(): void {
    this.clearAllActiveFileOps();
    if (this.hbTimer) {
      clearInterval(this.hbTimer);
      this.hbTimer = undefined;
    }
    if (this.silenceTimer) {
      clearTimeout(this.silenceTimer);
      this.silenceTimer = undefined;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private resetSilence(ws: PcWebSocketLike): void {
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    this.silenceTimer = setTimeout(() => {
      if (this.ws !== ws) return;
      try {
        ws.close(PC_CLOSE.HEARTBEAT_TIMEOUT, "workspace silent");
      } catch {}
    }, this.silenceMs);
  }

  private send(frame: PcClientFrame): boolean {
    if (this.stopped || !this.ws || this.ws.readyState !== WS_OPEN) return false;
    try {
      this.ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  /** Everything at work here, and a key or button a bot still holds down when no pointer action runs. */
  private currentRuns(): PcActiveWork[] {
    const runs: PcActiveWork[] = [...this.activeRuns.values(), ...this.activeFileOps.values()].map(
      ({ runId, botTitle, summary, startedAt, inputMode }: Pick<ActiveRun, "runId" | "botTitle" | "summary" | "startedAt" | "inputMode">) => ({
        runId,
        botTitle,
        summary,
        startedAt,
        ...(inputMode === undefined ? {} : { inputMode }),
      }),
    );
    const held = this.heldInputMeta;
    if (held !== undefined && this.macScreen?.hasHeldInput() === true && !runs.some((run) => run.inputMode === "pointer_keys")) {
      runs.push({
        runId: held.runId,
        botTitle: held.botTitle,
        summary: held.target ? `Holding pointer or key in ${held.target}` : "Holding pointer or key",
        startedAt: held.startedAt,
        inputMode: "pointer_keys",
      });
    }
    return runs;
  }

  private publishState(error?: string): void {
    const runs = this.currentRuns();
    // The workspace is told of one: whoever has the pointer and keyboard, else the first.
    const first = runs.find((run) => run.inputMode === "pointer_keys") ?? runs[0];
    if (this.connected) {
      this.send({ t: "pc_status", active: first ? { ...first, ...(runs.length > 1 ? { count: runs.length } : {}) } : null });
    }
    this.opts.onState?.({
      connected: this.connected,
      runs,
      ...(error !== undefined ? { error } : {}),
    });
  }

  private connect(): void {
    if (this.stopped) return;
    let url: string;
    let headers: Record<string, string>;
    try {
      url = personalLinkUrl(this.config.hubUrl);
      headers = makePcUpgradeProof({
        url,
        computerId: this.config.computerId,
        pubKey: this.config.pubKey,
        now: Date.now(),
        sign: (msg) => signPersonalComputerMessage(this.config.privateKeyB64, msg),
      });
    } catch (err) {
      this.opts.onState?.({ connected: false, runs: this.currentRuns(), error: (err as Error).message });
      this.scheduleReconnect(false);
      return;
    }

    let ws: PcWebSocketLike;
    try {
      ws = openWebSocket(this.wsCtor, url, headers);
    } catch (err) {
      this.opts.onState?.({ connected: false, runs: this.currentRuns(), error: (err as Error).message });
      this.scheduleReconnect(false);
      return;
    }

    this.ws = ws;
    let stage: "challenge" | "welcome" | "live" = "challenge";
    let closed = false;

    const onSocketClosed = (code: number, reason: string) => {
      if (closed) return;
      closed = true;
      if (this.ws === ws) {
        this.ws = undefined;
        this.connected = false;
        this.clearTimers();
      }
      if (this.stopped) return;

      if (code === PC_CLOSE.REVOKED || code === PC_CLOSE.UNAUTHORIZED || code === PC_CLOSE.PROTOCOL_MISMATCH) {
        this.stopped = true;
        this.revoked = true;
        void this.stopWork().finally(() => {
          this.opts.onState?.({ connected: false, runs: [], error: reason || "personal computer access revoked" });
          this.opts.onRevoked?.(reason || "personal computer access revoked");
        });
        return;
      }

      // The workspace gives up every screen call with the link, so none runs on here, queued ones included, and no
      // mouse button or key stays down.
      if (this.macScreen) {
        this.heldInputMeta = undefined;
        void this.macScreen
          .stop(undefined, false)
          .then((released) => {
            if (released && !this.stopped) this.publishState();
          })
          .catch(() => {});
      }

      this.opts.onState?.({
        connected: false,
        runs: this.currentRuns(),
        ...(reason ? { error: reason } : {}),
      });
      this.scheduleReconnect(code === PC_CLOSE.RESTART);
    };

    attachSocketListeners(ws, {
      open: () => {
        if (this.ws !== ws || this.stopped) return;
        this.resetSilence(ws);
      },
      message: (raw) => {
        if (this.ws !== ws || this.stopped) return;
        this.resetSilence(ws);
        let frame: PcHubFrame;
        try {
          frame = JSON.parse(raw) as PcHubFrame;
        } catch {
          return;
        }
        if (!frame || typeof frame !== "object" || typeof frame.t !== "string") return;

        if (stage === "challenge") {
          if (frame.t !== "challenge" || typeof frame.nonce !== "string") {
            ws.close(PC_CLOSE.BAD_FRAME, "expected challenge");
            return;
          }
          if (isPcUpgradeProofMessage(frame.nonce)) {
            ws.close(PC_CLOSE.BAD_FRAME, "challenge must not be an upgrade proof");
            return;
          }
          const sig = signPersonalComputerMessage(this.config.privateKeyB64, frame.nonce);
          stage = "welcome";
          this.send({
            t: "hello",
            computerId: this.config.computerId,
            pubKey: this.config.pubKey,
            sig,
            name: this.config.name,
            platform: this.config.platform,
            protocol: PC_PROTOCOL,
          });
          return;
        }

        if (stage === "welcome") {
          if (frame.t !== "welcome") {
            ws.close(PC_CLOSE.BAD_FRAME, "expected welcome");
            return;
          }
          stage = "live";
          this.connected = true;
          this.attempt = 0;
          this.hbTimer = setInterval(() => {
            this.send({ t: "hb", at: new Date().toISOString() });
          }, this.heartbeatMs);
          // Reconcile any runs the person stopped while this link was offline so the lead learns they were stopped.
          for (const [runId, item] of [...this.pendingStoppedRuns]) {
            const sent = this.send({
              t: "pc_run_result",
              id: item.id,
              runId: item.runId,
              stdout: "",
              stderr: "",
              exitCode: null,
              timedOut: false,
              truncated: false,
              stoppedByPerson: true,
            });
            if (sent) this.pendingStoppedRuns.delete(runId);
          }
          this.publishState();
          return;
        }

        this.handleFrame(frame);
      },
      close: (code, reason) => onSocketClosed(code, reason),
      error: () => {
        // Close event follows on socket errors; if not, ensure reconnect triggers.
      },
    });
  }

  private scheduleReconnect(fast: boolean): void {
    if (this.stopped) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const delayMs = fast
      ? this.reconnectBaseMs
      : Math.min(this.reconnectMaxMs, this.reconnectBaseMs * 2 ** Math.min(this.attempt++, 10));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delayMs);
  }

  private handleFrame(frame: PcHubFrame): void {
    switch (frame.t) {
      case "hb":
      case "challenge":
      case "welcome":
        return;

      case "pc_run": {
        const startedAt = new Date().toISOString();
        const activeSummary = pcActionSummary("run", frame.command);
        const running = runAfter(this.sweeps, () =>
          runPersonalCommand({
            runId: frame.runId,
            clientId: this.clientId,
            command: frame.command,
            timeoutSec: frame.timeoutSec,
            ...(frame.cwd !== undefined ? { cwd: frame.cwd } : {}),
            ...(this.opts.homeDir !== undefined ? { homeDir: this.opts.homeDir } : {}),
          }),
        );
        const entry: ActiveRun = {
          runId: frame.runId,
          botTitle: frame.botTitle,
          summary: activeSummary,
          startedAt,
          stop: running.stop,
          done: Promise.resolve(),
          stoppedByPerson: false,
          stoppedByLead: false,
        };
        this.activeRuns.set(frame.runId, entry);
        this.publishState();

        entry.done = running.promise.then((res) => {
          this.activeRuns.delete(frame.runId);
          const stoppedByPerson = res.stoppedByPerson === true || entry.stoppedByPerson;
          const stoppedByLead = !stoppedByPerson && entry.stoppedByLead;
          this.publishState();

          // Never send late results after switch-off or shutdown.
          if (this.stopped || this.revoked) return;
          const resultFrame: PcClientFrame = {
            t: "pc_run_result",
            id: frame.id,
            runId: frame.runId,
            stdout: stoppedByPerson || stoppedByLead ? "" : res.stdout,
            stderr: stoppedByPerson || stoppedByLead ? "" : res.stderr,
            exitCode: stoppedByPerson || stoppedByLead ? null : res.exitCode,
            timedOut: stoppedByPerson || stoppedByLead ? false : res.timedOut,
            truncated: stoppedByPerson || stoppedByLead ? false : res.truncated,
            ...(stoppedByPerson ? { stoppedByPerson: true } : {}),
            ...(res.error !== undefined && !stoppedByPerson && !stoppedByLead ? { error: res.error } : {}),
          };
          const sent = this.send(resultFrame);
          if (!sent && stoppedByPerson) {
            if (this.pendingStoppedRuns.size >= 64) {
              const oldest = this.pendingStoppedRuns.keys().next().value;
              if (oldest !== undefined) this.pendingStoppedRuns.delete(oldest);
            }
            this.pendingStoppedRuns.set(frame.runId, { id: frame.id, runId: frame.runId });
          }
        });
        return;
      }

      case "pc_read_file": {
        this.activeFileOps.set(frame.id, {
          key: frame.id,
          runId: frame.id,
          botTitle: frame.botTitle,
          summary: pcActionSummary("read_file", frame.path),
          startedAt: new Date().toISOString(),
        });
        this.publishState();
        const res = readPersonalFile({
          path: frame.path,
          ...(frame.offset !== undefined ? { offset: frame.offset } : {}),
          ...(frame.limit !== undefined ? { limit: frame.limit } : {}),
          ...(this.opts.homeDir !== undefined ? { homeDir: this.opts.homeDir } : {}),
        });
        this.clearActiveFileOp(frame.id);
        this.publishState();
        if (this.stopped || this.revoked) return;
        this.send({ t: "pc_read_file_result", id: frame.id, ...res });
        return;
      }

      case "pc_write_file": {
        this.activeFileOps.set(frame.id, {
          key: frame.id,
          runId: frame.id,
          botTitle: frame.botTitle,
          summary: pcActionSummary("write_file", frame.path),
          startedAt: new Date().toISOString(),
        });
        this.publishState();
        const res = writePersonalFile({
          path: frame.path,
          content: frame.content,
          ...(frame.append !== undefined ? { append: frame.append } : {}),
          ...(this.opts.homeDir !== undefined ? { homeDir: this.opts.homeDir } : {}),
        });
        this.clearActiveFileOp(frame.id);
        this.publishState();
        if (this.stopped || this.revoked) return;
        this.send({ t: "pc_write_file_result", id: frame.id, ...res });
        return;
      }

      case "pc_fetch_file": {
        // Scope every transfer to one transfer of one bot (unique transferId, or bot + path fallback).
        const transferKey = frame.transferId ?? `${frame.botKey ?? frame.botTitle}\0${frame.path}`;
        if (frame.offset === 0 && !frame.transferId) {
          this.stoppedFetches.delete(transferKey);
        }
        const stoppedTransfer = this.stoppedFetches.get(transferKey);
        if (stoppedTransfer) {
          if (!this.stopped && !this.revoked) {
            this.send({
              t: "pc_fetch_file_result",
              id: frame.id,
              ...(stoppedTransfer.byPerson
                ? { stoppedByPerson: true, error: PC_REFUSE.stoppedByPerson }
                : { stoppedByLead: true, error: PC_REFUSE.stoppedByLead }),
            });
          }
          return;
        }
        const existing = this.activeFileOps.get(transferKey);
        const startedAt = existing?.startedAt ?? new Date().toISOString();
        if (existing?.timer) clearTimeout(existing.timer);
        const op: ActiveFileOp = {
          key: transferKey,
          runId: frame.transferId ?? frame.id,
          botTitle: frame.botTitle,
          summary: pcActionSummary("fetch_file", frame.path),
          startedAt,
          isFetch: true,
          timer: setTimeout(() => {
            if (this.activeFileOps.get(transferKey) === op) {
              this.clearActiveFileOp(transferKey);
              this.publishState();
            }
          }, 10_000),
        };
        this.activeFileOps.set(transferKey, op);
        this.publishState();
        const res = fetchPersonalFileChunk({
          path: frame.path,
          offset: frame.offset,
          length: frame.length,
          ...(this.opts.homeDir !== undefined ? { homeDir: this.opts.homeDir } : {}),
        });
        const chunkBytes = res.dataB64 ? Buffer.from(res.dataB64, "base64").length : 0;
        const fetchFinished =
          Boolean(res.error) || res.bytes === undefined || frame.offset + chunkBytes >= res.bytes;
        if (fetchFinished && this.activeFileOps.get(transferKey) === op) {
          this.clearActiveFileOp(transferKey);
          this.publishState();
        }
        if (this.stopped || this.revoked) return;
        this.send({ t: "pc_fetch_file_result", id: frame.id, ...res });
        return;
      }

      case "pc_stop": {
        void this.stopWork(frame.runId, frame.byPerson !== false).then((stopped) => {
          if (this.stopped || this.revoked) return;
          this.send({ t: "pc_stop_result", id: frame.id, stopped });
        });
        return;
      }

      case "pc_screenshot":
      case "pc_screen_tree":
      case "pc_screen_act":
      case "pc_screen_input": {
        this.handleScreenFrame(frame);
        return;
      }
    }
  }

  private handleScreenFrame(frame: PcScreenHubFrame): void {
    if (this.untoldStop?.botTitle === frame.botTitle) {
      const soon = Date.now() < this.untoldStop.until;
      this.untoldStop = undefined;
      if (soon) {
        this.send({ t: resultTypeForFrame(frame), id: frame.id, runId: frame.runId, stoppedByPerson: true } as PcClientFrame);
        return;
      }
    }
    const startedAt = new Date().toISOString();
    const action: PersonalComputerScreenAction =
      frame.t === "pc_screenshot"
        ? "screenshot"
        : frame.t === "pc_screen_tree"
          ? "screen_tree"
          : frame.t === "pc_screen_act"
            ? "screen_act"
            : "screen_input";
    const explicitTarget =
      frame.t === "pc_screenshot" || frame.t === "pc_screen_tree" || frame.t === "pc_screen_input"
        ? frame.app ?? frame.windowTitle
        : undefined;
    if (explicitTarget) this.lastScreenTarget = explicitTarget;
    const target = explicitTarget ?? this.lastScreenTarget;
    const summary =
      frame.t === "pc_screen_input"
        ? pcScreenInputBannerSummary(frame.inputKind, {
            ...(target ? { app: target } : {}),
            ...(frame.key ? { key: frame.key } : {}),
          })
        : pcActionSummary(
            action,
            frame.t === "pc_screenshot"
              ? [frame.app, frame.windowTitle].filter(Boolean).join(" · ")
              : frame.t === "pc_screen_tree"
                ? [frame.app, frame.windowTitle, frame.root].filter(Boolean).join(" · ")
                : frame.act === "choose" && frame.option !== undefined
                  ? `${frame.act} ${frame.ref}: ${pcCharCountLabel(Array.from(frame.option).length)}`
                  : frame.act === "type" && frame.text !== undefined
                    ? `${frame.act} ${frame.ref}: ${pcCharCountLabel(Array.from(frame.text).length)}`
                    : `${frame.act} ${frame.ref}`,
          );
    const inputMode: PcInputMode = frame.t === "pc_screen_input" ? "pointer_keys" : "screen";
    const controller = this.getMacScreen();

    const entry: ActiveRun = {
      runId: frame.runId,
      botTitle: frame.botTitle,
      summary,
      startedAt,
      inputMode,
      stop: async (byPerson = true) => {
        await controller.stop(frame.runId, byPerson);
        return { found: true, sure: true };
      },
      done: Promise.resolve(),
      stoppedByPerson: false,
      stoppedByLead: false,
    };
    this.activeRuns.set(frame.runId, entry);
    this.publishState();

    entry.done = controller.handle(frame).then((reply) => {
      this.activeRuns.delete(frame.runId);
      const replyTarget =
        (reply.t === "pc_screenshot_result" || reply.t === "pc_screen_tree_result")
          ? reply.app ?? reply.windowTitle
          : reply.t === "pc_screen_act_result"
            ? reply.app
            : undefined;
      if (replyTarget) this.lastScreenTarget = replyTarget;
      if (controller.hasHeldInput()) {
        const heldTarget = target ?? this.lastScreenTarget;
        this.heldInputMeta ??= {
          runId: frame.runId,
          botTitle: frame.botTitle,
          startedAt,
          ...(heldTarget ? { target: heldTarget } : {}),
        };
      } else {
        this.heldInputMeta = undefined;
      }
      const stoppedByPerson = entry.stoppedByPerson || (!entry.stoppedByLead && reply.stoppedByPerson === true);
      const stoppedByLead = !stoppedByPerson && (entry.stoppedByLead || reply.stoppedByLead === true);
      this.publishState();

      if (this.stopped || this.revoked) return;
      if (stoppedByPerson) {
        this.send({
          t: reply.t,
          id: frame.id,
          runId: frame.runId,
          stoppedByPerson: true,
        } as PcClientFrame);
        return;
      }
      if (stoppedByLead) {
        this.send({
          t: reply.t,
          id: frame.id,
          runId: frame.runId,
          stoppedByLead: true,
        } as PcClientFrame);
        return;
      }
      this.send(reply);
    });
  }
}
