// Dedicated WebSocket server for personal computers (`GET /personal/link`), completely separate from `/node/link`.
// Challenge -> Ed25519 hello -> welcome -> heartbeats, status updates, and request/reply execution.
import type { PersonalComputerActive } from "../../shared/contracts.ts";
import { closeReason } from "../../shared/node_link.ts";
import { isPersonalComputerId, PC_REFUSE } from "../../shared/personal_computer.ts";
import {
  PC_CLOSE,
  PC_HEARTBEAT_INTERVAL_SECS,
  PC_HEARTBEAT_TIMEOUT_SECS,
  PC_LINK_PATH,
  PC_PROTOCOL,
  type PcClientFrame,
  type PcHubFrame,
  readPcUpgradeProof,
  verifyPcUpgradeProof,
} from "../../shared/personal_computer_link.ts";
import { verifyEd25519 } from "../../shared/upgrade_proof.ts";
import type { Hub } from "../api/hub.ts";
import { isoMs } from "../auth/index.ts";
import { type Route, type Socket, type SocketHandler, upgrade } from "../http/route.ts";
import { hubId } from "../link/server.ts";
import { getOn } from "../people/store.ts";
import {
  countEnabled,
  getPersonalComputer,
  revokePersonalComputer,
  touchPersonalComputerSeen,
} from "./store.ts";
import { emitPersonalComputerChanged, runtimeHooks } from "./tools.ts";

const HELLO_TIMEOUT_MS = 10_000;
const STOP_TIMEOUT_MS = 5_000;

export type PcLinkErrorKind = "offline" | "switch_off" | "stopped_by_person" | "lost" | "timeout";

export class PcLinkError extends Error {
  constructor(
    readonly kind: PcLinkErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "PcLinkError";
  }
}

type PendingRequest = {
  id: string;
  tag:
    | "pc_run"
    | "pc_read_file"
    | "pc_write_file"
    | "pc_fetch_file"
    | "pc_stop"
    | "pc_screenshot"
    | "pc_screen_tree"
    | "pc_screen_act"
    | "pc_screen_input";
  runId?: string;
  stoppedByPerson?: boolean;
  timer: Timer;
  resolve: (frame: PcClientFrame) => void;
  reject: (error: PcLinkError) => void;
};

type SocketState = {
  nonce: string;
  phase: "hello" | "linked" | "closed";
  computerId?: string;
  personId?: string;
  name?: string;
  epoch?: number;
  revoked?: boolean;
  active?: PersonalComputerActive;
  helloTimer?: Timer;
  heartbeat?: Timer;
  silence?: Timer;
  pending: Map<string, PendingRequest>;
};

export type PcLinkTimings = {
  helloMs: number;
  heartbeatMs: number;
  silenceMs: number;
};

type RevokeListener = (computerId: string, reason: "switch_off" | "stopped_by_person", runId?: string) => void;

const newNonce = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");

export class PersonalComputerLink {
  timings: PcLinkTimings = {
    helloMs: HELLO_TIMEOUT_MS,
    heartbeatMs: PC_HEARTBEAT_INTERVAL_SECS * 1000,
    silenceMs: PC_HEARTBEAT_TIMEOUT_SECS * 1000,
  };
  private readonly live = new Map<string, { epoch: number; ws: Socket; state: SocketState }>();
  private readonly revokeListeners = new Set<RevokeListener>();
  private readonly lateRunResultListeners = new Set<
    (computerId: string, frame: Extract<PcClientFrame, { t: "pc_run_result" }>) => void
  >();
  private nextEpoch = 0;
  readonly socket: SocketHandler;

  constructor(private readonly hub: Hub) {
    this.socket = {
      open: (ws) => this.open(ws),
      message: (ws, message) => this.message(ws, message),
      close: (ws) => this.closed(ws),
    };
    hub.shutdown.signal.addEventListener("abort", () => {
      for (const entry of [...this.live.values()]) {
        this.close(entry.ws, entry.state, PC_CLOSE.RESTART, "workspace restarting");
      }
      this.live.clear();
    });
  }

  onInvalidated(listener: RevokeListener): () => void {
    this.revokeListeners.add(listener);
    return () => this.revokeListeners.delete(listener);
  }

  onLateRunResult(
    listener: (computerId: string, frame: Extract<PcClientFrame, { t: "pc_run_result" }>) => void,
  ): () => void {
    this.lateRunResultListeners.add(listener);
    return () => this.lateRunResultListeners.delete(listener);
  }

  private notifyLateRunResult(computerId: string, frame: Extract<PcClientFrame, { t: "pc_run_result" }>): void {
    for (const listener of this.lateRunResultListeners) {
      try {
        listener(computerId, frame);
      } catch (error) {
        console.warn("personal_computers: late run result listener failed:", error);
      }
    }
  }

  private notifyInvalidated(computerId: string, reason: "switch_off" | "stopped_by_person", runId?: string): void {
    for (const listener of this.revokeListeners) {
      try {
        listener(computerId, reason, runId);
      } catch (error) {
        console.warn("personal_computers: invalidation listener failed:", error);
      }
    }
  }

  isOnline(computerId: string): boolean {
    const entry = this.live.get(computerId);
    return entry !== undefined && entry.state.phase === "linked" && !entry.state.revoked;
  }

  linkEpoch(computerId: string): number | undefined {
    const entry = this.live.get(computerId);
    return entry && entry.state.phase === "linked" && !entry.state.revoked ? entry.epoch : undefined;
  }

  liveState(computerId: string): { online: boolean; active?: PersonalComputerActive } {
    const entry = this.live.get(computerId);
    if (!entry || entry.state.phase !== "linked" || entry.state.revoked) return { online: false };
    return {
      online: true,
      ...(entry.state.active ? { active: entry.state.active } : {}),
    };
  }

  /** Immediately severs a revoked/disabled computer and rejects all in-flight requests so no late reply is delivered. */
  disconnectRevoked(computerId: string, reason: string): void {
    this.notifyInvalidated(computerId, "switch_off");
    const entry = this.live.get(computerId);
    if (!entry) return;
    entry.state.revoked = true;
    this.rejectAll(entry.state, new PcLinkError("switch_off", PC_REFUSE.switchOff));
    this.live.delete(computerId);
    this.close(entry.ws, entry.state, PC_CLOSE.REVOKED, reason);
  }

  /** Sends Stop to the computer. When `byPerson` is true, in-flight runs are immediately marked stopped by the person. */
  async stopWork(computerId: string, runId?: string, byPerson = true): Promise<boolean> {
    if (byPerson) this.notifyInvalidated(computerId, "stopped_by_person", runId);
    const entry = this.live.get(computerId);
    if (!entry || entry.state.phase !== "linked" || entry.state.revoked) return false;
    if (byPerson) {
      for (const req of entry.state.pending.values()) {
        if (
          (req.tag === "pc_run" ||
            req.tag === "pc_screenshot" ||
            req.tag === "pc_screen_tree" ||
            req.tag === "pc_screen_act" ||
            req.tag === "pc_screen_input") &&
          (runId === undefined || req.runId === runId)
        ) {
          req.stoppedByPerson = true;
        }
      }
    }
    try {
      const reply = await this.request(
        computerId,
        { t: "pc_stop", id: crypto.randomUUID(), ...(runId !== undefined ? { runId } : {}), byPerson },
        STOP_TIMEOUT_MS,
      );
      return reply.t === "pc_stop_result" ? reply.stopped : false;
    } catch {
      return false;
    }
  }

  /** Sends one request frame (`pc_run`, `pc_read_file`, `pc_write_file`, `pc_fetch_file`, `pc_stop`) and awaits reply. */
  request(
    computerId: string,
    frame: Extract<PcHubFrame, { id: string }>,
    timeoutMs: number,
  ): Promise<PcClientFrame> {
    const entry = this.live.get(computerId);
    if (!entry || entry.state.phase !== "linked" || entry.state.revoked) {
      const stored = getPersonalComputer(this.hub.db.conn, computerId);
      if (!stored || stored.revokedAt !== undefined) {
        return Promise.reject(new PcLinkError("switch_off", PC_REFUSE.switchOff));
      }
      return Promise.reject(new PcLinkError("offline", PC_REFUSE.offline(stored.name)));
    }
    const { ws, state } = entry;
    return new Promise<PcClientFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        state.pending.delete(frame.id);
        reject(new PcLinkError("timeout", PC_REFUSE.lost));
      }, timeoutMs);
      const pending: PendingRequest = {
        id: frame.id,
        tag: frame.t,
        ...("runId" in frame && typeof frame.runId === "string" ? { runId: frame.runId } : {}),
        timer,
        resolve,
        reject,
      };
      state.pending.set(frame.id, pending);
      if (!this.write(ws, state, frame)) {
        clearTimeout(timer);
        state.pending.delete(frame.id);
        reject(new PcLinkError("lost", PC_REFUSE.lost));
      }
    });
  }

  private nowIso(): string {
    return isoMs(this.hub.clock.now());
  }

  private write(ws: Socket, state: SocketState, frame: PcHubFrame): boolean {
    if (state.phase === "closed") return false;
    try {
      return ws.send(JSON.stringify(frame)) >= 0;
    } catch {
      return false;
    }
  }

  private close(ws: Socket, state: SocketState, code: number, reason: string): void {
    if (state.phase === "closed") return;
    state.phase = "closed";
    this.clearTimers(state);
    try {
      ws.close(code, closeReason(reason));
    } catch {}
  }

  private clearTimers(state: SocketState): void {
    if (state.helloTimer) clearTimeout(state.helloTimer);
    if (state.heartbeat) clearInterval(state.heartbeat);
    if (state.silence) clearTimeout(state.silence);
    state.helloTimer = undefined;
    state.heartbeat = undefined;
    state.silence = undefined;
  }

  private rejectAll(state: SocketState, error: PcLinkError): void {
    for (const req of state.pending.values()) {
      clearTimeout(req.timer);
      req.reject(error);
    }
    state.pending.clear();
  }

  private resetSilence(ws: Socket, state: SocketState): void {
    if (state.silence) clearTimeout(state.silence);
    state.silence = setTimeout(() => {
      this.close(ws, state, PC_CLOSE.HEARTBEAT_TIMEOUT, "no heartbeat");
    }, this.timings.silenceMs);
  }

  private open(ws: Socket): void {
    const state: SocketState = {
      nonce: newNonce(),
      phase: "hello",
      pending: new Map(),
    };
    ws.data.state = state;
    this.write(ws, state, { t: "challenge", nonce: state.nonce });
    state.helloTimer = setTimeout(() => {
      this.close(ws, state, PC_CLOSE.BAD_FRAME, "no hello within 10 s");
    }, this.timings.helloMs);
  }

  private message(ws: Socket, raw: string | Buffer): void {
    const state = ws.data.state as SocketState | undefined;
    if (!state || state.phase === "closed") return;
    const text = typeof raw === "string" ? raw : raw.toString("utf8");
    let frame: PcClientFrame;
    try {
      frame = JSON.parse(text) as PcClientFrame;
    } catch {
      this.close(ws, state, PC_CLOSE.BAD_FRAME, "invalid JSON frame");
      return;
    }
    if (!frame || typeof frame !== "object" || typeof frame.t !== "string") {
      this.close(ws, state, PC_CLOSE.BAD_FRAME, "missing frame tag");
      return;
    }
    if (state.phase === "hello") {
      this.handleHello(ws, state, frame);
      return;
    }
    this.handleLinked(ws, state, frame);
  }

  private handleHello(ws: Socket, state: SocketState, frame: PcClientFrame): void {
    if (state.helloTimer) clearTimeout(state.helloTimer);
    state.helloTimer = undefined;
    if (frame.t !== "hello") {
      this.close(ws, state, PC_CLOSE.BAD_FRAME, "expected hello frame");
      return;
    }
    if (frame.protocol !== PC_PROTOCOL) {
      this.close(ws, state, PC_CLOSE.PROTOCOL_MISMATCH, `protocol ${frame.protocol} unsupported; expected ${PC_PROTOCOL}`);
      return;
    }
    if (
      !isPersonalComputerId(frame.computerId) ||
      typeof frame.pubKey !== "string" ||
      typeof frame.sig !== "string" ||
      typeof frame.name !== "string" ||
      (frame.platform !== "macos" && frame.platform !== "linux")
    ) {
      this.close(ws, state, PC_CLOSE.BAD_FRAME, "malformed hello frame");
      return;
    }
    const stored = getPersonalComputer(this.hub.db.conn, frame.computerId);
    if (!stored) {
      this.close(ws, state, PC_CLOSE.UNAUTHORIZED, "unknown personal computer");
      return;
    }
    if (stored.revokedAt !== undefined) {
      this.close(ws, state, PC_CLOSE.REVOKED, "personal computer switch is off");
      return;
    }
    const owner = getOn(this.hub.db.conn, stored.personId);
    if (!owner || owner.removedAt !== undefined) {
      revokePersonalComputer(this.hub.db.conn, stored.computerId, this.hub.clock.now());
      this.close(ws, state, PC_CLOSE.REVOKED, "owner is no longer in this workspace");
      return;
    }
    if (stored.pubKey !== frame.pubKey) {
      this.close(ws, state, PC_CLOSE.UNAUTHORIZED, "public key mismatch");
      return;
    }
    if (!verifyEd25519(stored.pubKey, state.nonce, frame.sig)) {
      this.close(ws, state, PC_CLOSE.UNAUTHORIZED, "invalid signature");
      return;
    }

    const epoch = ++this.nextEpoch;
    const previous = this.live.get(stored.computerId);
    state.phase = "linked";
    state.computerId = stored.computerId;
    state.personId = stored.personId;
    state.name = frame.name.trim() || stored.name;
    state.epoch = epoch;
    this.live.set(stored.computerId, { epoch, ws, state });
    if (previous) {
      this.rejectAll(previous.state, new PcLinkError("lost", PC_REFUSE.lost));
      this.close(previous.ws, previous.state, PC_CLOSE.REPLACED, "replaced by a newer connection");
    }

    touchPersonalComputerSeen(this.hub.db.conn, stored.computerId, this.hub.clock.now(), state.name);
    this.write(ws, state, {
      t: "welcome",
      computerId: stored.computerId,
      name: state.name,
      hubId: hubId(),
      protocol: PC_PROTOCOL,
    });
    state.heartbeat = setInterval(() => {
      this.write(ws, state, { t: "hb", at: this.nowIso() });
    }, this.timings.heartbeatMs);
    this.resetSilence(ws, state);

    emitPersonalComputerChanged(
      this.hub,
      { personId: stored.personId, computerId: stored.computerId, change: "online" },
      `${state.name} came online`,
    );
  }

  private handleLinked(ws: Socket, state: SocketState, frame: PcClientFrame): void {
    const computerId = state.computerId!;
    const personId = state.personId!;
    if (state.revoked || this.live.get(computerId)?.epoch !== state.epoch) return;
    this.resetSilence(ws, state);

    switch (frame.t) {
      case "hello":
        this.close(ws, state, PC_CLOSE.BAD_FRAME, "unexpected hello after welcome");
        return;
      case "hb": {
        const stored = getPersonalComputer(this.hub.db.conn, computerId);
        const owner = getOn(this.hub.db.conn, personId);
        if (!stored || stored.revokedAt !== undefined || !owner || owner.removedAt !== undefined) {
          this.disconnectRevoked(computerId, "personal computer switch is off");
          return;
        }
        touchPersonalComputerSeen(this.hub.db.conn, computerId, this.hub.clock.now());
        return;
      }
      case "bye": {
        if (frame.revoke === true) {
          const revoked = revokePersonalComputer(this.hub.db.conn, computerId, this.hub.clock.now());
          this.disconnectRevoked(computerId, "personal computer turned off by owner");
          if (revoked) {
            if (countEnabled(this.hub.db.conn) === 0) runtimeHooks(this.hub).notifyPresenceChanged(false);
            emitPersonalComputerChanged(
              this.hub,
              { personId, computerId, change: "disabled" },
              `Disabled personal computer ${state.name ?? computerId}`,
            );
          }
          return;
        }
        this.close(ws, state, 1000, "client bye");
        return;
      }
      case "pc_status": {
        const wasBusy = state.active !== undefined;
        state.active = frame.active ?? undefined;
        const isBusy = state.active !== undefined;
        if (wasBusy !== isBusy || isBusy) {
          emitPersonalComputerChanged(
            this.hub,
            { personId, computerId, change: isBusy ? "busy" : "idle" },
            isBusy ? `${state.name ?? computerId} is running ${state.active!.summary}` : `${state.name ?? computerId} is idle`,
          );
        }
        return;
      }
      case "pc_run_result":
      case "pc_read_file_result":
      case "pc_write_file_result":
      case "pc_fetch_file_result":
      case "pc_stop_result":
      case "pc_screenshot_result":
      case "pc_screen_tree_result":
      case "pc_screen_act_result":
      case "pc_screen_input_result": {
        const pending = state.pending.get(frame.id);
        if (!pending) {
          // Reconcile offline Stop notices flushed when a computer reconnects after a disconnect.
          if (frame.t === "pc_run_result" && frame.stoppedByPerson === true && !state.revoked) {
            const stored = getPersonalComputer(this.hub.db.conn, computerId);
            if (stored && stored.revokedAt === undefined) {
              this.notifyLateRunResult(computerId, frame);
            }
          }
          return;
        }
        state.pending.delete(frame.id);
        clearTimeout(pending.timer);
        // Never deliver a late result after the computer was revoked or the person pressed Stop.
        const stored = getPersonalComputer(this.hub.db.conn, computerId);
        if (state.revoked || !stored || stored.revokedAt !== undefined) {
          pending.reject(new PcLinkError("switch_off", PC_REFUSE.switchOff));
          return;
        }
        if (pending.stoppedByPerson && frame.t === "pc_run_result") {
          pending.resolve({
            t: "pc_run_result",
            id: frame.id,
            runId: frame.runId,
            stdout: "",
            stderr: "",
            exitCode: null,
            timedOut: false,
            truncated: false,
            stoppedByPerson: true,
          });
          return;
        }
        if (
          pending.stoppedByPerson &&
          (frame.t === "pc_screenshot_result" ||
            frame.t === "pc_screen_tree_result" ||
            frame.t === "pc_screen_act_result" ||
            frame.t === "pc_screen_input_result")
        ) {
          pending.resolve({
            t: frame.t,
            id: frame.id,
            runId: frame.runId,
            stoppedByPerson: true,
          } as PcClientFrame);
          return;
        }
        pending.resolve(frame);
        return;
      }
    }
  }

  private closed(ws: Socket): void {
    const state = ws.data.state as SocketState | undefined;
    if (!state) return;
    const wasLinked = state.phase === "linked";
    state.phase = "closed";
    this.clearTimers(state);
    const error = state.revoked
      ? new PcLinkError("switch_off", PC_REFUSE.switchOff)
      : new PcLinkError("lost", PC_REFUSE.lost);
    this.rejectAll(state, error);
    const computerId = state.computerId;
    const personId = state.personId;
    if (computerId && this.live.get(computerId)?.epoch === state.epoch) {
      this.live.delete(computerId);
      if (wasLinked && !state.revoked && personId) {
        touchPersonalComputerSeen(this.hub.db.conn, computerId, this.hub.clock.now());
        emitPersonalComputerChanged(
          this.hub,
          { personId, computerId, change: "offline" },
          `${state.name ?? computerId} went offline`,
        );
      }
    }
  }
}

export const personalComputerLinkArea = (hub: Hub): PersonalComputerLink =>
  hub.area("personal_computers_link", (h) => new PersonalComputerLink(h));

/** HTTP upgrade handler for `GET /personal/link`. */
export const personalComputerLinkRoute: Route = (req, ctx) => {
  const proof = readPcUpgradeProof(req.headers);
  if (proof !== undefined) {
    const url = new URL(req.url);
    const host = req.headers.get("host") ?? url.host;
    const stored = getPersonalComputer(ctx.hub.db.conn, proof.computerId);
    const check = verifyPcUpgradeProof(proof, {
      host,
      path: PC_LINK_PATH,
      now: ctx.hub.clock.now(),
      ...(stored ? { pubKey: stored.pubKey } : {}),
    });
    if (!check.ok) {
      return new Response(check.why, { status: 401 });
    }
  }
  return upgrade(req, ctx, personalComputerLinkArea(ctx.hub).socket);
};
