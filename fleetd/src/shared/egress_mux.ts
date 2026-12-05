// Both ends of a browser exit's one WebSocket (./egress_wire.ts): the workspace's (`open`, a stream to a host and port
// through the machine) and the machine's (`accept`, which connects each). Each stream is a Duplex, held to its window
// both ways, so one slow stream never holds the socket. The socket itself is the caller's: it hands each binary
// message to `receive`, tells `closed` when it went, and gives `send` and `close`.
import { Duplex } from "node:stream";
import { CHUNK, CLOSE, CREDIT, DATA, decode, encode, END, type FrameType, MAX_STREAMS, OPEN, OPENED, parseTarget, readU32, target, u32, WINDOW } from "./egress_wire.ts";

export type MuxLink = {
  /** One binary message out. */
  send(bytes: Uint8Array): void;
  close(): void;
};

/** The machine's side: a connection to `host:port`, or a throw whose message says plainly why not. */
export type Accept = (host: string, port: number) => Promise<Duplex>;

const text = new TextEncoder();
const untext = new TextDecoder();

class Stream extends Duplex {
  /** Bytes it may still send. */
  private window = WINDOW;
  /** Writes waiting on the window. */
  private readonly held: { bytes: Buffer; done: (e?: Error | null) => void }[] = [];
  /** Bytes taken in, and of those, credited back. */
  private took = 0;
  private credited = 0;
  /** The other side closed it, so no CLOSE goes back. */
  gone = false;

  constructor(
    private readonly mux: EgressMux,
    readonly id: number,
  ) {
    super({ allowHalfOpen: true });
  }

  override _write(chunk: Buffer, _enc: BufferEncoding, done: (e?: Error | null) => void): void {
    this.held.push({ bytes: chunk, done });
    this.pump();
  }

  override _final(done: (e?: Error | null) => void): void {
    if (!this.gone) this.mux.frame(END, this.id);
    done();
  }

  override _read(): void {
    this.credit();
  }

  override _destroy(e: Error | null, done: (e: Error | null) => void): void {
    for (const h of this.held.splice(0)) h.done(e ?? new Error("the stream closed"));
    this.mux.forget(this, e?.message ?? "");
    done(e);
  }

  /** More window from the other side. */
  grant(n: number): void {
    this.window += n;
    this.pump();
  }

  /** The other side's bytes; false when it sent past the window it was given. */
  arrive(bytes: Uint8Array): boolean {
    if (this.took + bytes.length - this.credited > WINDOW) return false;
    this.took += bytes.length;
    this.push(Buffer.from(bytes));
    queueMicrotask(() => this.credit());
    return true;
  }

  private credit(): void {
    if (this.destroyed) return;
    const consumed = this.took - this.readableLength - this.credited;
    if (consumed >= WINDOW / 2) {
      this.credited += consumed;
      this.mux.frame(CREDIT, this.id, u32(consumed));
    }
  }

  private pump(): void {
    while (this.held.length && this.window > 0 && !this.destroyed) {
      const h = this.held[0]!;
      const n = Math.min(h.bytes.length, this.window, CHUNK);
      this.mux.frame(DATA, this.id, h.bytes.subarray(0, n));
      this.window -= n;
      if (n === h.bytes.length) {
        this.held.shift();
        h.done();
      } else h.bytes = h.bytes.subarray(n);
    }
  }
}

export class EgressMux {
  private readonly streams = new Map<number, Stream>();
  /** The workspace's OPENs waiting on their answer. */
  private readonly opening = new Map<number, { resolve: (s: Duplex) => void; reject: (e: Error) => void }>();
  private next = 1;
  private over = false;
  /** Told each time it carries no streams any more (the machine's idle close). */
  onEmpty: (() => void) | undefined;

  constructor(
    private readonly link: MuxLink,
    /** The machine's side; none on the workspace's, which refuses every OPEN. */
    private readonly accept?: Accept,
  ) {}

  /** Streams open or opening. */
  get size(): number {
    return this.streams.size + this.opening.size;
  }

  frame(type: FrameType, stream: number, payload?: Uint8Array): void {
    if (!this.over) this.link.send(encode(type, stream, payload));
  }

  /** The workspace's side: a stream to `host:port` through the machine. Rejects with the machine's reason. */
  open(host: string, port: number): Promise<Duplex> {
    if (this.over) return Promise.reject(new Error("the machine's connection closed"));
    if (this.size >= MAX_STREAMS) return Promise.reject(new Error("too many connections at once"));
    const id = this.next;
    this.next += 2;
    return new Promise((resolve, reject) => {
      this.opening.set(id, { resolve, reject });
      this.frame(OPEN, id, text.encode(target(host, port)));
    });
  }

  /** One binary message from the socket. */
  receive(bytes: Uint8Array): void {
    const f = decode(bytes);
    if (!f || this.over) return;
    const s = this.streams.get(f.stream);
    switch (f.type) {
      case OPEN:
        return void this.accepting(f.stream, untext.decode(f.payload));
      case OPENED: {
        const waiting = this.opening.get(f.stream);
        if (!waiting) return;
        this.opening.delete(f.stream);
        const stream = new Stream(this, f.stream);
        this.streams.set(f.stream, stream);
        return waiting.resolve(stream);
      }
      case DATA:
        if (s && !s.arrive(f.payload)) this.drop(s, "it sent past its window");
        return;
      case CREDIT: {
        const n = readU32(f.payload);
        if (s && n !== undefined) s.grant(n);
        return;
      }
      case END:
        if (s) s.push(null);
        return;
      case CLOSE: {
        const reason = untext.decode(f.payload);
        const waiting = this.opening.get(f.stream);
        if (waiting) {
          this.opening.delete(f.stream);
          waiting.reject(new Error(reason || "the machine refused it"));
          this.emptied();
        }
        if (s) {
          s.gone = true;
          s.destroy();
        }
        return;
      }
    }
  }

  private async accepting(id: number, said: string): Promise<void> {
    if (!this.accept) return this.frame(CLOSE, id, text.encode("this end opens nothing"));
    if (this.streams.has(id) || this.opening.has(id)) return this.frame(CLOSE, id, text.encode("that stream is open already"));
    if (this.size >= MAX_STREAMS) return this.frame(CLOSE, id, text.encode("too many connections at once"));
    const to = parseTarget(said);
    if (!to) return this.frame(CLOSE, id, text.encode("it names no host and port"));
    // Held while it connects, so the count and a CLOSE for it see it.
    let cancelled = false;
    this.opening.set(id, { resolve: () => {}, reject: () => (cancelled = true) });
    let socket: Duplex;
    try {
      socket = await this.accept(to.host, to.port);
    } catch (e) {
      if (this.opening.delete(id) && !cancelled) this.frame(CLOSE, id, text.encode((e as Error).message));
      this.emptied();
      return;
    }
    this.opening.delete(id);
    if (cancelled || this.over) {
      socket.destroy();
      return this.emptied();
    }
    const stream = new Stream(this, id);
    this.streams.set(id, stream);
    this.frame(OPENED, id);
    socket.on("error", () => stream.destroy());
    stream.on("error", () => socket.destroy());
    socket.on("close", () => stream.destroy());
    stream.on("close", () => socket.destroy());
    socket.pipe(stream);
    stream.pipe(socket);
  }

  private drop(s: Stream, why: string): void {
    s.destroy(new Error(why));
  }

  /** A stream that ended: the other side is told, unless it said so first. */
  forget(s: Stream, why: string): void {
    if (this.streams.get(s.id) !== s) return;
    this.streams.delete(s.id);
    if (!s.gone) this.frame(CLOSE, s.id, text.encode(why));
    this.emptied();
  }

  private emptied(): void {
    if (this.size === 0 && !this.over) this.onEmpty?.();
  }

  /** The socket went: every stream ends. */
  closed(): void {
    if (this.over) return;
    this.over = true;
    for (const w of this.opening.values()) w.reject(new Error("the machine's connection closed"));
    this.opening.clear();
    for (const s of [...this.streams.values()]) {
      s.gone = true;
      s.destroy();
    }
    this.streams.clear();
  }

  /** Closes the socket and every stream. */
  close(): void {
    this.closed();
    this.link.close();
  }
}
