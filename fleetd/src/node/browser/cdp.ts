// The node's DevTools connection to a session's Chrome: its own pipe
// (`--remote-debugging-pipe`, NUL-framed JSON on fds 3 and 4), shared by the broker and the agent's proxy. The broker's
// calls and the proxy's forwarded commands go under ids of the connection's own; each answer goes back to whoever
// asked, under their id. Events go to the broker's listeners, and to the proxy unless they are on a session the
// broker attached for itself (its sessions are as if they didn't exist to the driver).
const CALL_TIMEOUT = 30_000;
/** How long and how many of the events the proxy's next listener is kept (`holdProxyEvents`). */
const HOLD_EVENTS_MS = 10_000;
const HOLD_EVENTS_MAX = 10_000;

export type Event = { method: string; params: Record<string, unknown>; sessionId?: string };
export type Message = { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string; [k: string]: unknown };

/** A way to the browser: frames out, frames in. */
export interface Transport {
  send(text: string): boolean;
  onMessage(fn: (text: string) => void): void;
  onClose(fn: () => void): void;
  close(): void;
}

type Waiter =
  | { kind: "broker"; resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
  | { kind: "proxy"; theirs: unknown }
  | { kind: "attach"; target: string; resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void };

export class Cdp {
  private readonly waiting = new Map<number, Waiter>();
  private readonly ownSessions = new Set<string>();
  private readonly ownTargets = new Set<string>();
  /** Targets the broker attaches to now: their `attachedToTarget` waits until its answer says which is its own. */
  private readonly attaching = new Map<string, Event[]>();
  private readonly listeners = new Set<(e: Event) => void>();
  private proxy: ((message: Message) => void) | undefined;
  private held: Message[] | undefined;
  private holdTimer: ReturnType<typeof setTimeout> | undefined;
  private next: number;
  private closed = false;
  /** Told once the connection closed, by itself or by `shut`. */
  private readonly closes: (() => void)[] = [];

  /** `firstId`: its first command's id, past every id an earlier connection to the same Chrome used, so an answer
   * that one left in flight never meets this one's command (../place/box_chrome.ts `reattachChrome`). */
  constructor(
    private readonly transport: Transport,
    firstId = 1,
  ) {
    this.next = firstId;
    transport.onMessage((text) => this.receive(text));
    transport.onClose(() => this.close());
  }

  private receive(text: string): void {
    let message: Message;
    try {
      message = JSON.parse(text) as Message;
    } catch {
      return;
    }
    if (typeof message.id === "number") this.answer(message.id, message);
    else if (typeof message.method === "string") {
      this.event({ method: message.method, params: message.params ?? {}, ...(message.sessionId ? { sessionId: message.sessionId } : {}) });
    }
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const w of this.waiting.values()) if (w.kind !== "proxy") w.reject(new Error("the browser closed"));
    this.waiting.clear();
    this.listeners.clear();
    this.stopHolding();
    this.proxy = undefined;
    for (const fn of this.closes.splice(0)) fn();
  }

  /** Calls `fn` once the connection closed. */
  onClose(fn: () => void): void {
    if (this.closed) fn();
    else this.closes.push(fn);
  }

  /** The broker's own sessions and their targets, to carry onto a new connection to the same Chrome (`adoptOwned`). */
  owned(): { sessions: string[]; targets: string[] } {
    return { sessions: [...this.ownSessions], targets: [...this.ownTargets] };
  }

  /** Sessions and targets an earlier connection to this Chrome attached for the broker: they stay hidden from the
   * driver here too, and the driver may not name them. */
  adoptOwned(o: { sessions: string[]; targets: string[] }): void {
    for (const s of o.sessions) this.ownSessions.add(s);
    for (const t of o.targets) this.ownTargets.add(t);
  }

  /** The id its next command takes. */
  nextId(): number {
    return this.next;
  }

  isClosed(): boolean {
    return this.closed;
  }

  private event(e: Event): void {
    for (const fn of this.listeners) fn(e);
    const session = e.sessionId ?? (e.params.sessionId as string | undefined);
    if (session !== undefined && this.ownSessions.has(session)) return;
    if (e.method === "Target.attachedToTarget") {
      const target = (e.params.targetInfo as { targetId?: string } | undefined)?.targetId ?? "";
      const held = this.attaching.get(target);
      if (held) {
        held.push(e);
        return;
      }
    }
    this.proxy?.(toMessage(e));
  }

  private answer(id: number, message: Message): void {
    const w = this.waiting.get(id);
    if (!w) return;
    this.waiting.delete(id);
    const error = message.error as { message?: string } | undefined;
    const result = (message.result ?? {}) as Record<string, unknown>;
    if (w.kind === "broker") {
      if (error) w.reject(new Error(error.message ?? "the browser refused the command"));
      else w.resolve(result);
    } else if (w.kind === "proxy") {
      this.proxy?.({ ...message, id: w.theirs as number });
    } else {
      const mine = error ? undefined : (result.sessionId as string | undefined);
      if (mine !== undefined) {
        this.ownSessions.add(mine);
        this.ownTargets.add(w.target);
      }
      for (const held of this.attaching.get(w.target) ?? []) {
        const sid = held.params.sessionId;
        if (sid !== mine && (typeof sid !== "string" || !this.ownSessions.has(sid))) this.proxy?.(toMessage(held));
      }
      this.attaching.delete(w.target);
      if (error) w.reject(new Error(error.message ?? "the browser refused the command"));
      else w.resolve(result);
    }
  }

  /** The broker's own listener of every event. Returns its stop. */
  events(fn: (e: Event) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** The proxy's listener: answers to its commands, and the events the driver may see. One at a time. A listener
   * after `holdProxyEvents` gets what was kept first. */
  proxyEvents(fn: ((message: Message) => void) | undefined): void {
    const held = this.held;
    this.stopHolding();
    this.proxy = fn;
    if (fn && held) for (const m of held) fn(m);
  }

  /**
   * Keeps the events the driver may see until the proxy's next listener, with none now: the agent's connection that
   * the in-box driver hands to the proxy at a seal (box_driver.ts) misses none of them on its way. At most
   * HOLD_EVENTS_MAX of them, for HOLD_EVENTS_MS: the driver gives up on its way here sooner, and closes its socket.
   */
  holdProxyEvents(): void {
    if (this.proxy || this.closed) return;
    const held: Message[] = [];
    this.held = held;
    this.proxy = (m) => {
      if (held.length < HOLD_EVENTS_MAX) held.push(m);
    };
    this.holdTimer = setTimeout(() => {
      if (this.held !== held) return;
      this.stopHolding();
      this.proxy = undefined;
    }, HOLD_EVENTS_MS);
    (this.holdTimer as { unref?: () => void }).unref?.();
  }

  private stopHolding(): void {
    clearTimeout(this.holdTimer);
    this.holdTimer = undefined;
    this.held = undefined;
  }

  isOwn(session: string): boolean {
    return this.ownSessions.has(session);
  }

  /** Marks an auto-attached child session of a broker-owned session as broker-owned, hidden from the driver. */
  ownSession(session: string): void {
    this.ownSessions.add(session);
  }

  /** Forgets a broker-owned session once it has detached. */
  releaseSession(session: string): void {
    this.ownSessions.delete(session);
  }

  isOwnTarget(target: string): boolean {
    return this.ownTargets.has(target);
  }

  private wait(id: number, method: string, waiter: (resolve: (v: Record<string, unknown>) => void, reject: (e: Error) => void) => Waiter): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`${method}: no answer in ${CALL_TIMEOUT / 1000} s`));
      }, CALL_TIMEOUT);
      this.waiting.set(
        id,
        waiter(
          (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          (e) => {
            clearTimeout(timer);
            reject(new Error(`${method}: ${e.message}`));
          },
        ),
      );
    });
  }

  /** The broker's command, answered to it alone. */
  call(session: string | undefined, method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error("the browser closed"));
    const id = this.next++;
    const answer = this.wait(id, method, (resolve, reject) => ({ kind: "broker", resolve, reject }));
    if (!this.transport.send(JSON.stringify({ id, method, params, ...(session ? { sessionId: session } : {}) }))) {
      this.waiting.delete(id);
      return Promise.reject(new Error("the browser closed"));
    }
    return answer;
  }

  /** Attaches the broker to `target`, flattened: the session is its own, hidden from the driver. */
  async attach(target: string): Promise<string> {
    if (this.closed) throw new Error("the browser closed");
    const id = this.next++;
    this.attaching.set(target, this.attaching.get(target) ?? []);
    const answer = this.wait(id, "Target.attachToTarget", (resolve, reject) => ({ kind: "attach", target, resolve, reject }));
    this.transport.send(JSON.stringify({ id, method: "Target.attachToTarget", params: { targetId: target, flatten: true } }));
    let result: Record<string, unknown>;
    try {
      result = await answer;
    } catch (e) {
      for (const held of this.attaching.get(target) ?? []) this.proxy?.(toMessage(held));
      this.attaching.delete(target);
      throw e;
    }
    const session = result.sessionId;
    if (typeof session !== "string") throw new Error("Target.attachToTarget: no session");
    return session;
  }

  /** What `Browser.getVersion` says; asked once, as `browserTarget` is. */
  version(): Promise<Record<string, unknown>> {
    this.versioned ??= this.call(undefined, "Browser.getVersion");
    this.versioned.catch(() => (this.versioned = undefined));
    return this.versioned;
  }
  private versioned: Promise<Record<string, unknown>> | undefined;

  /** The browser's own target, which a session of the broker's on the whole browser attaches to; undefined when it
   * names none (a test's stand-in). Asked once: it stays the same while the browser runs. */
  browserTarget(): Promise<string | undefined> {
    this.browser ??= this.call(undefined, "Target.getTargetInfo").then((r) => {
      const { targetId, type } = (r.targetInfo ?? {}) as { targetId?: string; type?: string };
      return type === "browser" && targetId ? targetId : undefined;
    });
    this.browser.catch(() => (this.browser = undefined));
    return this.browser;
  }
  private browser: Promise<string | undefined> | undefined;

  /** A command whose answer nobody waits for. */
  post(session: string | undefined, method: string, params: Record<string, unknown> = {}): void {
    if (this.closed) return;
    const id = this.next++;
    this.transport.send(JSON.stringify({ id, method, params, ...(session ? { sessionId: session } : {}) }));
  }

  /** The driver's command, under an id of the connection's own; its answer goes back under the driver's. */
  forward(message: Message): boolean {
    if (this.closed) return false;
    const id = this.next++;
    this.waiting.set(id, { kind: "proxy", theirs: message.id ?? null });
    if (!this.transport.send(JSON.stringify({ ...message, id }))) {
      this.waiting.delete(id);
      return false;
    }
    return true;
  }

  shut(): void {
    this.transport.close();
    this.close();
  }
}

const toMessage = (e: Event): Message => ({ method: e.method, params: e.params, ...(e.sessionId ? { sessionId: e.sessionId } : {}) });

/** A command the browser didn't answer in time. */
export class NoAnswer extends Error {
  constructor(what: string) {
    super(`${what}: no answer in time`);
  }
}

/** `p`, or a `NoAnswer` for `what`, once `deadline` (ms since the epoch) passes first. */
export function by<T>(p: Promise<T>, deadline: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new NoAnswer(what)), Math.max(0, deadline - Date.now()));
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/**
 * Whether the browser on `cdp` opens a page and runs a line in it within `ms`: undefined when it does, else why not.
 * A Chrome can answer on its pipe and still never get a page going (one that hung starting up as the machine's
 * desktop services stalled); handed to a session, every command of its agent's waits on it until agent-browser gives
 * up. The page is the broker's own, closed again before anyone else sees the browser.
 */
export async function opensPage(cdp: Cdp, ms: number, closing: (closed: Promise<void>) => void): Promise<string | undefined> {
  const deadline = Date.now() + ms;
  let target: string | undefined;
  try {
    const created = await by(cdp.call(undefined, "Target.createTarget", { url: "about:blank" }), deadline, "Target.createTarget");
    if (typeof created.targetId !== "string") return "Target.createTarget: no page";
    target = created.targetId;
    const page = await by(cdp.attach(target), deadline, "Target.attachToTarget");
    await by(cdp.call(page, "Runtime.evaluate", { expression: "1", returnByValue: true }), deadline, "Runtime.evaluate");
    return undefined;
  } catch (e) {
    return (e as Error).message;
  } finally {
    if (target !== undefined) closing(closePage(cdp, target, Math.max(deadline, Date.now() + 1_000)));
  }
}

/** Closes the broker's own page `target`, and waits (until `deadline`) until the browser no longer lists it, so a
 * session's start or its agent never takes it for the browser's page. */
export async function closePage(cdp: Cdp, target: string, deadline: number): Promise<void> {
  let destroyed = false;
  const off = cdp.events((e) => {
    if (e.method === "Target.targetDestroyed" && e.params.targetId === target) destroyed = true;
  });
  try {
    await by(cdp.call(undefined, "Target.closeTarget", { targetId: target }), deadline, "Target.closeTarget");
    while (!destroyed && Date.now() < deadline) {
      const { targetInfos } = (await by(cdp.call(undefined, "Target.getTargets"), deadline, "Target.getTargets")) as { targetInfos?: { targetId: string }[] };
      if (!(targetInfos ?? []).some((t) => t.targetId === target)) return;
      await Bun.sleep(5);
    }
  } catch {} finally {
    off();
  }
}
