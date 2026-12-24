// Pure-Node `/personal/link` WebSocket client for a person's own computer.
// Connects with Ed25519 challenge-response (and upgrade proof when the injected WebSocket supports custom headers),
// executes commands and file operations in the person's real `$HOME`, tracks live active work, logs local activity,
// and honors Stop and switch-off immediately (even while offline).
import { randomUUID } from "node:crypto";
import {
  pcActionSummary,
  type PcActiveWork,
  type PersonalComputerActivityEntry,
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
  readPersonalFile,
  runPersonalCommand,
  writePersonalFile,
} from "./exec.ts";
import { appendActivityHistory } from "./history.ts";
import { addPendingRevoke, signPersonalComputerMessage } from "./key.ts";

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
  onState?: (state: { connected: boolean; active: PcActiveWork | null; error?: string }) => void;
  onRevoked?: (reason: string) => void;
  onActivity?: (entry: PersonalComputerActivityEntry) => void;
};

type ActiveRun = {
  runId: string;
  botTitle: string;
  summary: string;
  startedAt: string;
  stop: () => Promise<void>;
  done: Promise<void>;
  stoppedByPerson: boolean;
};

const WS_OPEN = 1;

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

  constructor(
    private readonly config: PcChildConfig,
    private readonly opts: PersonalComputerClientOptions = {},
  ) {
    const ctor = opts.WebSocket ?? (globalThis.WebSocket as unknown as PcWebSocketCtor | undefined);
    if (!ctor) {
      throw new Error("No WebSocket implementation available for personal computer client.");
    }
    this.wsCtor = ctor;
    this.heartbeatMs = opts.heartbeatMs ?? PC_HEARTBEAT_INTERVAL_SECS * 1000;
    this.silenceMs = opts.silenceMs ?? PC_HEARTBEAT_TIMEOUT_SECS * 1000;
    this.reconnectBaseMs = opts.reconnectBaseMs ?? 250;
    this.reconnectMaxMs = opts.reconnectMaxMs ?? 5_000;
  }

  start(): void {
    if (this.stopped) return;
    this.connect();
  }

  /** Stops active work on this computer immediately (works even offline), killing detached descendants too. */
  async stopWork(runId?: string): Promise<boolean> {
    const targets: ActiveRun[] = [];
    if (runId) {
      const one = this.activeRuns.get(runId);
      if (one) targets.push(one);
    } else {
      targets.push(...this.activeRuns.values());
    }
    if (targets.length === 0) return false;
    for (const run of targets) {
      run.stoppedByPerson = true;
    }
    await Promise.all(
      targets.map(async (run) => {
        await run.stop().catch(() => {});
        await run.done.catch(() => {});
      }),
    );
    this.publishState();
    return true;
  }

  /** Turns off or cleanly stops this child: kills all running work at once, optionally revokes on hub or queues offline revoke. */
  async shutdown(revoke = false): Promise<void> {
    if (this.stopped && (!revoke || this.revoked)) return;
    this.stopped = true;
    if (revoke) this.revoked = true;
    this.clearTimers();

    // Kill every running command + detached descendants first, never waiting on the network.
    await this.stopWork();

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
    this.opts.onState?.({ connected: false, active: null });
  }

  private clearTimers(): void {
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

  private currentActive(): PcActiveWork | null {
    const runs = [...this.activeRuns.values()];
    const first = runs[0];
    if (!first) return null;
    return {
      runId: first.runId,
      botTitle: first.botTitle,
      summary: first.summary,
      startedAt: first.startedAt,
      ...(runs.length > 1 ? { count: runs.length } : {}),
    };
  }

  private publishState(error?: string): void {
    const active = this.currentActive();
    if (this.connected) {
      this.send({ t: "pc_status", active });
    }
    this.opts.onState?.({
      connected: this.connected,
      active,
      ...(error !== undefined ? { error } : {}),
    });
  }

  private recordActivity(entry: Omit<PersonalComputerActivityEntry, "id" | "at">): void {
    const full: PersonalComputerActivityEntry = {
      id: randomUUID(),
      at: new Date().toISOString(),
      ...entry,
    };
    try {
      appendActivityHistory(this.config.dataDir, full);
    } catch {
      // Never fail a command or crash the child if local history fails to write.
    }
    this.opts.onActivity?.(full);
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
      this.opts.onState?.({ connected: false, active: this.currentActive(), error: (err as Error).message });
      this.scheduleReconnect(false);
      return;
    }

    let ws: PcWebSocketLike;
    try {
      ws = openWebSocket(this.wsCtor, url, headers);
    } catch (err) {
      this.opts.onState?.({ connected: false, active: this.currentActive(), error: (err as Error).message });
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
          this.opts.onState?.({ connected: false, active: null, error: reason || "personal computer access revoked" });
          this.opts.onRevoked?.(reason || "personal computer access revoked");
        });
        return;
      }

      this.opts.onState?.({
        connected: false,
        active: this.currentActive(),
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
        const summary = pcActionSummary("run", frame.command);
        const running = runPersonalCommand({
          runId: frame.runId,
          command: frame.command,
          timeoutSec: frame.timeoutSec,
          ...(frame.cwd !== undefined ? { cwd: frame.cwd } : {}),
          ...(this.opts.homeDir !== undefined ? { homeDir: this.opts.homeDir } : {}),
        });
        const entry: ActiveRun = {
          runId: frame.runId,
          botTitle: frame.botTitle,
          summary,
          startedAt,
          stop: running.stop,
          done: Promise.resolve(),
          stoppedByPerson: false,
        };
        this.activeRuns.set(frame.runId, entry);
        this.publishState();

        entry.done = running.promise.then((res) => {
          this.activeRuns.delete(frame.runId);
          const stoppedByPerson = res.stoppedByPerson === true || entry.stoppedByPerson;
          const status = stoppedByPerson
            ? "stopped"
            : res.timedOut
              ? "timeout"
              : res.error
                ? "error"
                : res.exitCode === 0
                  ? "ok"
                  : `exit ${res.exitCode ?? 1}`;
          this.recordActivity({
            botTitle: frame.botTitle,
            action: "run",
            summary,
            status,
          });
          this.publishState();

          // Never send late results after switch-off or shutdown.
          if (this.stopped || this.revoked) return;
          this.send({
            t: "pc_run_result",
            id: frame.id,
            runId: frame.runId,
            stdout: stoppedByPerson ? "" : res.stdout,
            stderr: stoppedByPerson ? "" : res.stderr,
            exitCode: stoppedByPerson ? null : res.exitCode,
            timedOut: stoppedByPerson ? false : res.timedOut,
            truncated: stoppedByPerson ? false : res.truncated,
            ...(stoppedByPerson ? { stoppedByPerson: true } : {}),
            ...(res.error !== undefined && !stoppedByPerson ? { error: res.error } : {}),
          });
        });
        return;
      }

      case "pc_read_file": {
        const res = readPersonalFile({
          path: frame.path,
          ...(frame.offset !== undefined ? { offset: frame.offset } : {}),
          ...(frame.limit !== undefined ? { limit: frame.limit } : {}),
          ...(this.opts.homeDir !== undefined ? { homeDir: this.opts.homeDir } : {}),
        });
        this.recordActivity({
          botTitle: frame.botTitle,
          action: "read_file",
          summary: frame.path,
          status: res.error ? "error" : "ok",
        });
        if (this.stopped || this.revoked) return;
        this.send({ t: "pc_read_file_result", id: frame.id, ...res });
        return;
      }

      case "pc_write_file": {
        const res = writePersonalFile({
          path: frame.path,
          content: frame.content,
          ...(frame.append !== undefined ? { append: frame.append } : {}),
          ...(this.opts.homeDir !== undefined ? { homeDir: this.opts.homeDir } : {}),
        });
        this.recordActivity({
          botTitle: frame.botTitle,
          action: "write_file",
          summary: frame.path,
          status: res.error ? "error" : "ok",
        });
        if (this.stopped || this.revoked) return;
        this.send({ t: "pc_write_file_result", id: frame.id, ...res });
        return;
      }

      case "pc_fetch_file": {
        const res = fetchPersonalFileChunk({
          path: frame.path,
          offset: frame.offset,
          length: frame.length,
          ...(this.opts.homeDir !== undefined ? { homeDir: this.opts.homeDir } : {}),
        });
        if (frame.offset === 0) {
          this.recordActivity({
            botTitle: frame.botTitle,
            action: "fetch_file",
            summary: frame.path,
            status: res.error ? "error" : "ok",
          });
        }
        if (this.stopped || this.revoked) return;
        this.send({ t: "pc_fetch_file_result", id: frame.id, ...res });
        return;
      }

      case "pc_stop": {
        void this.stopWork(frame.runId).then((stopped) => {
          if (this.stopped || this.revoked) return;
          this.send({ t: "pc_stop_result", id: frame.id, stopped });
        });
        return;
      }
    }
  }
}
