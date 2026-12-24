// Pure-Node `/personal/link` WebSocket client for a person's own computer.
// Connects with Ed25519 challenge-response (and upgrade proof when the injected WebSocket supports custom headers),
// executes commands and file operations in the person's real `$HOME`, tracks live active work,
// and honors Stop and switch-off immediately (even while offline).
import { randomUUID } from "node:crypto";
import {
  PC_REFUSE,
  pcActionSummary,
  type PcActiveWork,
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
  writePersonalFile,
} from "./exec.ts";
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
};

type ActiveRun = {
  runId: string;
  botTitle: string;
  summary: string;
  startedAt: string;
  stop: (byPerson?: boolean) => Promise<void>;
  done: Promise<void>;
  stoppedByPerson: boolean;
  stoppedByLead: boolean;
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
  private readonly clientId = randomUUID();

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

  /** Stops active work on this computer immediately (works even offline), killing detached descendants and any leftover processes tagged by this client. */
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
    let stoppedFileOp = false;
    for (const [key, op] of [...this.activeFileOps]) {
      if (runId && key !== runId && op.runId !== runId) continue;
      if (op.isFetch) {
        this.recordStoppedFetch(key, byPerson);
      }
      this.clearActiveFileOp(key);
      stoppedFileOp = true;
    }
    if (targets.length > 0) {
      await Promise.all(
        targets.map(async (run) => {
          await run.stop(byPerson).catch(() => {});
          await run.done.catch(() => {});
        }),
      );
    }
    // Sweep any processes still carrying this run's or client's mark (e.g. a leftover child spawned by an earlier command).
    let swept = false;
    if (runId) {
      if (findRunPids(runId).length > 0) {
        swept = true;
        await killRunTree(undefined, runId).catch(() => {});
      }
    } else {
      swept = await killClientRuns(this.clientId).catch(() => false);
    }
    if (targets.length > 0 || swept || stoppedFileOp) {
      this.publishState();
      return true;
    }
    return false;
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

  private currentActive(): PcActiveWork | null {
    const items: Array<{ runId: string; botTitle: string; summary: string; startedAt: string }> = [
      ...this.activeRuns.values(),
      ...this.activeFileOps.values(),
    ];
    const first = items[0];
    if (!first) return null;
    return {
      runId: first.runId,
      botTitle: first.botTitle,
      summary: first.summary,
      startedAt: first.startedAt,
      ...(items.length > 1 ? { count: items.length } : {}),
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
        const running = runPersonalCommand({
          runId: frame.runId,
          clientId: this.clientId,
          command: frame.command,
          timeoutSec: frame.timeoutSec,
          ...(frame.cwd !== undefined ? { cwd: frame.cwd } : {}),
          ...(this.opts.homeDir !== undefined ? { homeDir: this.opts.homeDir } : {}),
        });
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
    }
  }
}
