// The agent's browser commands next to its Chrome, in a hosted box: the part of `fleetd box-browser-rtc` (./box_rtc.ts)
// that serves the agent session's own CDP websocket on the box's loopback, so a click is a trip across the box rather
// than two across the internet (box → holder's proxy → box's Chrome and back).
//
// The trust split: the agent may be root in its box, so nothing secret goes in. What runs here is what a session
// without a filled value may do anyway: the proxy's own allowlist and refusals (guard.ts `refusal`), cookie values
// hidden from every message (guard.ts `scrubCookies`), the broker's own sessions and targets hidden from the driver as
// the holder's connection hides them (cdp.ts), and a person's control (session.ts `PAUSED`). What the broker keeps:
// every fill, and with it a sealed session's scrubbing and write checks (credentials.ts), the saved sign-ins, the
// egress token, the recording, takeover. A session that filled a value (`sealed`) is never driven here again: as the
// holder's word arrives, before any of the fill's own commands (they come after it on the same stream), its local
// sockets go on to the holder's proxy, as every later connection and one on any other path does: the guest's own port
// that goes over the link (../sandbox/guest.ts `redirect`). What they had in flight is answered as interrupted.
//
// What the broker needs to know of the driver goes to it in the background, on the bridge's own stream: that the
// session is in use (its idle end), which target each of the driver's sessions is on (for a sealed session's checks
// later, and its snapshot), the agent taking control back after a person handed it, and counts for its timing.
import { driverPage, refusal, refused, scrubCookies } from "./guard.ts";
import { PAUSED } from "./session.ts";
import type { BrowserControl } from "../../shared/contracts.ts";

/** Ids of the driver's commands on Chrome's connection: past the holder's (`firstIdFor`, below 2e9) and the bridge's
 * own few (from 2e9), under Chrome's 2^31. Each connection generation has its own tenth of them, as the holder's own
 * ids do (`firstIdFor`): a late answer to the bridge before it never matches a command of the next one's driver. */
export const DRIVER_ID_START = 2_050_000_000;
const DRIVER_ID_END = 2_147_000_000;
const DRIVER_ID_SPAN = (DRIVER_ID_END - DRIVER_ID_START) / 10;
/** The first id of the driver of connection generation `gen`. */
export const driverFirstId = (gen: number) => DRIVER_ID_START + (Math.abs(Math.trunc(gen)) % 10) * DRIVER_ID_SPAN;
/** What a command in flight at a seal is answered: never Chrome's answer, which could come after the fill. */
export const SEALED_IN_FLIGHT = "interrupted: the session went to the broker for a sign-in fill before this command's answer came, so whether it took effect is unknown; check the page before going on";
/** How often at most the holder hears the session is in use: its idle limit is in minutes. */
const USED_EVERY_MS = 5_000;
/** How long the driver's targets wait to go to the holder together. */
const TARGETS_EVERY_MS = 200;
/** How long a connection for the holder's proxy waits for the guest's port to it. */
const UPSTREAM_WAIT_MS = 5_000;
/** A full-page screenshot or a large DOM is several MB (cdp_proxy.ts). */
const MAX_MESSAGE = 128 << 20;

/** What the driver hears from and says to the bridge: Chrome's stream, and the holder's control channel. */
export type DriverOptions = {
  /** The one websocket path served here: the agent session's own (`/devtools/browser/<thread>.<signature>`). */
  path: string;
  /** Sends a CDP message to Chrome; false once it is gone. */
  chrome(text: string): boolean;
  /** A word to the holder, in the background. */
  holder(message: Record<string, unknown>): void;
  /** The holder's own sessions and targets so far (cdp.ts `owned`), hidden from the driver. */
  own?: { sessions: string[]; targets: string[] };
  /** It goes out through the workspace's own address: no context may name a proxy (guard.ts). */
  routed?: boolean;
  control?: BrowserControl;
  /** Its port on the box's loopback: a test's; 0 picks one. */
  port?: number;
  /** The holder's connection generation to this Chrome (broker.ts `Open.gen`): which ids the driver's commands take. */
  gen?: number;
};

/** A connection: run here (`local`), or carried to the holder's proxy (`piped`); a local one turns piped at a seal. */
type Data = { kind: "local" | "piped"; path: string; upstream?: WebSocket; queue: (string | Uint8Array)[]; closed?: boolean };
type Socket<D> = { data: D; send(message: string | Uint8Array): unknown; close(): void };
type Server<D> = { port?: number; upgrade(req: Request, options: { data: D }): boolean; stop(closeActive?: boolean): unknown };

/** Counts the holder's timing reads: commands run here, commands sent on to the holder's proxy, refusals given here. */
export type DriverCounts = { localCommands: number; upstreamCommands: number; localRefusals: number };

export class BoxDriver {
  private sealedNow = false;
  private controlNow: BrowserControl;
  private readonly routed: boolean;
  private readonly ownSessions = new Set<string>();
  private readonly ownTargets = new Set<string>();
  /** The holder's attaches in flight, by its command id: their target's `attachedToTarget` waits for the answer. */
  private readonly holderAttach = new Map<number, string>();
  private readonly held = new Map<string, Buffer[]>();
  private readonly pending = new Map<number, { ws: Socket<Data>; theirs: unknown }>();
  private readonly firstId: number;
  private readonly lastId: number;
  private next: number;
  private readonly locals = new Set<Socket<Data>>();
  /** The newest local socket: the one the events go to (cdp.ts `proxyEvents`, one at a time). */
  private events: Socket<Data> | undefined;
  private usedAt = 0;
  private targets: [string, string | null][] = [];
  private targetsTimer: ReturnType<typeof setTimeout> | undefined;
  private upstreamPort = Promise.withResolvers<number>();
  private server: Server<Data> | undefined;
  readonly counts: DriverCounts = { localCommands: 0, upstreamCommands: 0, localRefusals: 0 };

  constructor(private readonly o: DriverOptions) {
    this.controlNow = o.control ?? "agent";
    this.routed = o.routed ?? false;
    for (const s of o.own?.sessions ?? []) this.ownSessions.add(s);
    for (const t of o.own?.targets ?? []) this.ownTargets.add(t);
    this.firstId = driverFirstId(o.gen ?? 0);
    this.lastId = this.firstId + DRIVER_ID_SPAN - 1;
    this.next = this.firstId;
  }

  /** Listens on the box's loopback: its port. */
  listen(): number {
    const self = this;
    const server = Bun.serve<Data>({
      hostname: "127.0.0.1",
      port: this.o.port ?? 0,
      fetch(req, srv) {
        const path = new URL(req.url).pathname;
        const data: Data = { kind: path === self.o.path && !self.sealedNow ? "local" : "piped", path, queue: [] };
        if (srv.upgrade(req, { data })) return undefined;
        return new Response("Expected a WebSocket upgrade", { status: 426 });
      },
      websocket: {
        maxPayloadLength: MAX_MESSAGE,
        open: (ws) => self.opened(ws as unknown as Socket<Data>),
        message: (ws, raw) => self.message(ws as unknown as Socket<Data>, raw as string | Buffer),
        close: (ws) => self.closed(ws as unknown as Socket<Data>),
      },
    }) as unknown as Server<Data>;
    this.server = server;
    return server.port ?? 0;
  }

  /** The guest's port that goes over the link to the holder's proxy (../sandbox/guest.ts `redirect`). */
  setUpstream(port: number): void {
    this.upstreamPort.resolve(port);
  }

  /** The session filled a value: nothing more is driven here. Its connections go on to the holder's proxy from now
   * on, with the same sessions in the same Chrome, and so does every later connection. What they had in flight is
   * answered as interrupted, never with Chrome's answer (it could come after the fill). The holder hears of it first
   * on the bridge's stream, before any event after it: it keeps those for the agent's connection until it reaches its
   * proxy (cdp.ts `holdProxyEvents`), so the agent misses none. */
  seal(): void {
    if (this.sealedNow) return;
    this.sealedNow = true;
    this.flushTargets();
    this.o.holder({ driverSealed: true });
    for (const [, p] of this.pending) {
      if (!p.ws.data.closed) p.ws.send(JSON.stringify(refused(p.theirs, SEALED_IN_FLIGHT)));
    }
    for (const ws of [...this.locals]) {
      ws.data.kind = "piped";
      void this.pipe(ws, ws.data);
    }
    this.locals.clear();
    this.events = undefined;
    this.pending.clear();
  }

  sealed(): boolean {
    return this.sealedNow;
  }

  setControl(control: BrowserControl): void {
    this.controlNow = control;
  }

  stop(): void {
    this.flushTargets();
    this.server?.stop(true);
    this.server = undefined;
  }

  // guard.ts `GuardSession`.
  isOwn(session: string): boolean {
    return this.ownSessions.has(session);
  }
  isOwnTarget(target: string): boolean {
    return this.ownTargets.has(target);
  }

  /**
   * A command of the holder's on its way to Chrome: an attach of its own makes the session it answers with its own,
   * and its target's `attachedToTarget` waits until then (cdp.ts `attach`).
   */
  fromHolder(body: Buffer): void {
    if (!body.includes('"Target.attachToTarget"')) return;
    try {
      const m = JSON.parse(body.toString("utf8")) as { id?: unknown; method?: unknown; params?: { targetId?: unknown } };
      if (m.method !== "Target.attachToTarget" || typeof m.id !== "number" || typeof m.params?.targetId !== "string") return;
      this.holderAttach.set(m.id, m.params.targetId);
      if (!this.held.has(m.params.targetId)) this.held.set(m.params.targetId, []);
    } catch {}
  }

  /**
   * A message from Chrome. True when it was the driver's own (an answer to its command): it goes to the driver alone.
   * Every event still goes to the holder as before (the caller sends it on); the driver gets those not on the holder's
   * own sessions.
   */
  fromChrome(raw: Buffer): boolean {
    const { id, method, session } = peek(raw);
    if (id !== undefined) {
      if (id >= DRIVER_ID_START && id <= DRIVER_ID_END) {
        const p = this.pending.get(id);
        this.pending.delete(id);
        if (p && !p.ws.data.closed && p.ws.data.kind === "local") p.ws.send(withId(raw, p.theirs));
        return true;
      }
      const target = this.holderAttach.get(id);
      if (target !== undefined) this.holderAttached(id, target, raw);
      return false;
    }
    if (!method) return false;
    if (method.startsWith("Target.")) return this.targetEvent(method, session, raw), false;
    if (session !== undefined && this.ownSessions.has(session)) return false;
    const ws = this.events;
    if (!ws) return false;
    if (/^(Network|Fetch|Audits)\./.test(method)) {
      try {
        ws.send(JSON.stringify(scrubCookies(JSON.parse(raw.toString("utf8")) as Record<string, unknown>)));
      } catch {}
    } else ws.send(raw.toString("utf8"));
    return false;
  }

  private holderAttached(id: number, target: string, raw: Buffer): void {
    this.holderAttach.delete(id);
    let mine: string | undefined;
    try {
      const m = JSON.parse(raw.toString("utf8")) as { result?: { sessionId?: unknown }; error?: unknown };
      if (!m.error && typeof m.result?.sessionId === "string") mine = m.result.sessionId;
    } catch {}
    if (mine !== undefined) {
      this.ownSessions.add(mine);
      this.ownTargets.add(target);
    }
    const held = this.held.get(target) ?? [];
    this.held.delete(target);
    for (const e of held) {
      try {
        const sid = (JSON.parse(e.toString("utf8")) as { params?: { sessionId?: unknown } }).params?.sessionId;
        if (sid !== mine && (typeof sid !== "string" || !this.ownSessions.has(sid))) {
          if (typeof sid === "string") this.noteTarget(sid, target);
          this.toDriver(e);
        }
      } catch {}
    }
  }

  private targetEvent(method: string, outer: string | undefined, raw: Buffer): void {
    let params: Record<string, unknown>;
    try {
      params = ((JSON.parse(raw.toString("utf8")) as { params?: Record<string, unknown> }).params ?? {}) as Record<string, unknown>;
    } catch {
      return;
    }
    const inner = typeof params.sessionId === "string" ? params.sessionId : undefined;
    // On a session of the holder's, or naming one: never the driver's. A session attached under one of the holder's
    // (its auto-attached pages, frames and workers) is the holder's too.
    if ((outer !== undefined && this.ownSessions.has(outer)) || (inner !== undefined && this.ownSessions.has(inner))) {
      if (method === "Target.attachedToTarget" && inner !== undefined) this.ownSessions.add(inner);
      return;
    }
    if (method === "Target.attachedToTarget") {
      const target = (params.targetInfo as { targetId?: unknown } | undefined)?.targetId;
      const held = typeof target === "string" ? this.held.get(target) : undefined;
      if (held) return void held.push(raw);
      if (inner !== undefined && typeof target === "string") this.noteTarget(inner, target);
    } else if (method === "Target.detachedFromTarget" && inner !== undefined) {
      this.noteTarget(inner, null);
    }
    this.toDriver(raw);
  }

  private toDriver(raw: Buffer): void {
    this.events?.send(raw.toString("utf8"));
  }

  /** Which target the driver's session is on (null: gone), to the holder in a batch (session.ts `outgoing`). */
  private noteTarget(session: string, target: string | null): void {
    this.targets.push([session, target]);
    this.targetsTimer ??= setTimeout(() => this.flushTargets(), TARGETS_EVERY_MS);
  }

  private flushTargets(): void {
    clearTimeout(this.targetsTimer);
    this.targetsTimer = undefined;
    if (this.targets.length === 0) return;
    this.o.holder({ driverTargets: this.targets.splice(0) });
  }

  private opened(ws: Socket<Data>): void {
    const d = ws.data;
    if (d.kind === "local") {
      this.locals.add(ws);
      this.events = ws;
      return;
    }
    void this.pipe(ws, d);
  }

  /** A connection this driver doesn't serve, carried whole to the holder's proxy. */
  private async pipe(ws: Socket<Data>, d: Data): Promise<void> {
    const port = await Promise.race([this.upstreamPort.promise, Bun.sleep(UPSTREAM_WAIT_MS).then(() => undefined)]);
    if (d.closed) return;
    if (port === undefined) return void ws.close();
    const up = new WebSocket(`ws://127.0.0.1:${port}${d.path}`);
    d.upstream = up;
    up.onopen = () => {
      for (const m of d.queue.splice(0)) up.send(m);
    };
    up.onmessage = (e) => {
      if (!d.closed) ws.send(e.data as string | Uint8Array);
    };
    up.onclose = () => {
      if (!d.closed) ws.close();
    };
    up.onerror = () => {
      if (!d.closed) ws.close();
    };
  }

  private message(ws: Socket<Data>, raw: string | Buffer): void {
    const d = ws.data;
    if (d.kind === "piped") {
      this.counts.upstreamCommands += 1;
      if (d.upstream?.readyState === WebSocket.OPEN) d.upstream.send(raw);
      else d.queue.push(raw);
      return;
    }
    let command: { id?: unknown; method?: unknown; params?: Record<string, unknown>; sessionId?: unknown };
    try {
      command = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8")) as typeof command;
    } catch {
      return;
    }
    this.used();
    const why = this.refusal(command);
    if (why) {
      this.counts.localRefusals += 1;
      ws.send(JSON.stringify(refused(command.id ?? null, why)));
      return;
    }
    const id = this.next;
    this.next = this.next >= this.lastId ? this.firstId : this.next + 1;
    this.pending.set(id, { ws, theirs: command.id ?? null });
    if (!this.o.chrome(JSON.stringify({ ...command, id }))) {
      this.pending.delete(id);
      ws.send(JSON.stringify(refused(command.id ?? null, "the browser closed")));
      return;
    }
    this.counts.localCommands += 1;
    const page = driverPage(command);
    if (page) {
      this.flushTargets();
      this.o.holder({ driverPage: page });
    }
  }

  /** Why the command is refused here, as the holder's proxy would (session.ts `refusal`). */
  private refusal(command: { id?: unknown; method?: unknown; params?: Record<string, unknown>; sessionId?: unknown }): string | undefined {
    const why = refusal({ isOwn: (s) => this.isOwn(s), isOwnTarget: (t) => this.isOwnTarget(t), sealed: () => false, routed: this.routed }, command);
    if (why) return why;
    switch (this.controlNow) {
      case "agent":
        return undefined;
      // Handed back: the agent's first command takes control again (the holder hears so at once).
      case "handing_back":
        this.controlNow = "agent";
        this.o.holder({ take: true });
        return undefined;
      default:
        return PAUSED;
    }
  }

  private used(): void {
    const now = Date.now();
    if (now - this.usedAt < USED_EVERY_MS) return;
    this.usedAt = now;
    this.o.holder({ used: true });
  }

  private closed(ws: Socket<Data>): void {
    const d = ws.data;
    d.closed = true;
    if (d.kind === "piped") {
      d.upstream?.close();
      return;
    }
    this.locals.delete(ws);
    if (this.events === ws) this.events = [...this.locals].at(-1);
    for (const [id, p] of this.pending) if (p.ws === ws) this.pending.delete(id);
  }
}

/**
 * A message's id, or its method and session, read from its ends as Chrome writes them (`{"id":n,…` and
 * `{"method":"…",…,"sessionId":"…"}`), without parsing a screenshot's megabytes; parsed whole when it is written
 * otherwise, so a session is never missed.
 */
export function peek(raw: Buffer): { id?: number; method?: string; session?: string } {
  const head = raw.subarray(0, 64).toString("latin1");
  const id = /^\{"id":(\d+)[,}]/.exec(head);
  if (id) return { id: Number(id[1]) };
  const method = /^\{"method":"([^"\\]+)","params":/.exec(head)?.[1];
  if (method) {
    const tail = raw.subarray(Math.max(0, raw.length - 96)).toString("latin1");
    const session = /,"sessionId":"([0-9A-Za-z]+)"\}$/.exec(tail)?.[1];
    // A session named anywhere but at its end: parsed, to tell the message's own from one in its params.
    if (session !== undefined || !raw.includes('"sessionId":')) return { method, ...(session ? { session } : {}) };
  }
  try {
    const m = JSON.parse(raw.toString("utf8")) as { id?: unknown; method?: unknown; sessionId?: unknown };
    if (typeof m.id === "number") return { id: m.id };
    return {
      ...(typeof m.method === "string" ? { method: m.method } : {}),
      ...(typeof m.sessionId === "string" ? { session: m.sessionId } : {}),
    };
  } catch {
    return {};
  }
}

/** Chrome's answer `raw` under the agent's own id `theirs`: its id swapped where Chrome writes it, first. */
export function withId(raw: Buffer, theirs: unknown): string {
  const head = /^\{"id":\d+/.exec(raw.subarray(0, 32).toString("latin1"));
  if (!head) return JSON.stringify({ ...(JSON.parse(raw.toString("utf8")) as object), id: theirs ?? null });
  return `{"id":${JSON.stringify(theirs ?? null)}${raw.subarray(head[0].length).toString("utf8")}`;
}
