// The program sees a pipe that stays open across reconnects. Only unconfirmed input and signals are
// kept here. Output goes straight to the pipe, and can always be requested again from the last byte.
import { type Asked, driverward, type Driverward, type Ended, type Through, type Serviceward } from "../../shared/managed/driver.ts";
import { fresh, type Input, type Resize, type Signal, type Two } from "../../shared/managed/operation.ts";
import { encode, LIMITS, PROTOCOL, Reader } from "../../shared/managed/wire.ts";

export interface Link {
  send(bytes: Uint8Array): void;
  close(): void;
  listen(on: { bytes(chunk: Uint8Array): void; closed(): void }): void;
}

// The keeper's cancellation reply. Do not turn other refusals (for instance conflicting edits) into a retry.
const STOPPED = "Stopped before it began.";

type Restore = { bytes: Buffer; notice?: string };

type Write = { message: Input; data: Uint8Array; taken: () => void };
type Control = (Signal & { interrupted?: true }) | Resize;
type Running = {
  begin: Asked;
  from: Two;
  output(fd: 1 | 2, data: Uint8Array): void;
  done: PromiseWithResolvers<Ended>;
  waiting: boolean;
  cancelled: PromiseWithResolvers<boolean>;
  interrupted?: true;
  sent: number;
  writing?: Write;
  seq: number;
  pending: Control[];
};

export class Operations {
  #link?: Link;
  #open = new Map<string, Running>();
  #next = 0;
  #gates = new Map<number, PromiseWithResolvers<Through> & { interrupted?: true }>();
  #shutdown?: PromiseWithResolvers<void>;
  #ready: PromiseWithResolvers<Restore> | undefined = Promise.withResolvers<Restore>();

  async restore() {
    const saved = await this.#ready!.promise;
    this.#ready = undefined;
    return saved;
  }

  #have?: number;
  #holder = 0;
  #online = false;
  #pieces: Uint8Array[] = [];
  #offset = 0;
  #talk?: { at: number; bytes: Uint8Array; turnEnded: boolean; saved: PromiseWithResolvers<void> };

  connect(link: Link): void {
    this.#link?.close();
    this.#link = link;
    this.#online = false;
    this.#pieces = [];
    const have = this.#talk?.at ?? this.#have;
    this.#offset = have ?? 0;
    const reader = new Reader(driverward);
    link.listen({
      bytes: (chunk) => {
        if (link !== this.#link) return;
        try {
          for (const { message, data } of reader.push(chunk)) this.#receive(message, data);
        } catch {
          // A malformed or incompatible stream ends this link alone. No command has an exit until
          // a complete end arrives, even if the connection closed in its last byte.
          this.#disconnected(link);
          link.close();
        }
      },
      closed: () => this.#disconnected(link),
    });
    link.send(encode({ t: "hello", protocol: PROTOCOL, have } satisfies Serviceward));
  }

  #disconnected(link: Link) {
    if (this.#link !== link) return;
    this.#link = undefined;
    this.#online = false;
    if (this.#shutdown) this.#abandon();
  }

  // With the host shutting down there will be no reconnect. Leave open commands in
  // the service for recovery. Never fabricate an end or acknowledge a pending save.
  #abandon() {
    this.#shutdown!.resolve();
    for (const run of this.#open.values()) run.cancelled.resolve(false);
    const error = new Error("service disconnected during shutdown");
    for (const gate of this.#gates.values()) gate.reject(error);
    this.#talk?.saved.reject(error);
  }

  #resume() {
    this.#online = true;
    this.#sendTalk();
    for (const [op, run] of this.#open) {
      run.waiting = true;
      this.#send({ t: "follow", op, from: run.from, interrupted: run.interrupted });
    }
    for (const [n, gate] of this.#gates) this.#send({ t: "gate", n, interrupted: gate.interrupted });
  }

  #send(message: Serviceward, data?: Uint8Array) {
    if (this.#online) this.#link?.send(encode(message, data));
  }

  // Only one save in flight. If the link dies, replace the same tail from its first byte, even if
  // the service already has it. A driver starting over gets only whole, committed conversations.
  talk(at: number, bytes: Uint8Array, turnEnded: boolean): Promise<void> {
    if (this.#talk) throw new Error("conversation save still in flight");
    const saved = Promise.withResolvers<void>();
    this.#talk = { at, bytes, turnEnded, saved };
    this.#sendTalk();
    if (this.#shutdown && !this.#online) this.#abandon();
    return saved.promise;
  }

  #sendTalk() {
    if (!this.#talk) return;
    const { at, bytes, turnEnded } = this.#talk;
    for (let i = 0; i === 0 || i < bytes.length; i += LIMITS.dataBytes) {
      const data = bytes.subarray(i, i + LIMITS.dataBytes);
      const last = i + data.length === bytes.length;
      this.#send({ t: "talk", at: at + i, last, turnEnded: last && turnEnded || undefined }, data);
    }
  }

  gate(interrupted = false): Promise<Through> {
    const n = ++this.#next;
    const gate = { ...Promise.withResolvers<Through>(), interrupted: interrupted || undefined };
    this.#gates.set(n, gate);
    this.#send({ t: "gate", n, interrupted: gate.interrupted });
    if (this.#shutdown && !this.#online) this.#abandon();
    return gate.promise;
  }

  commands = 0;

  // The service saves the edits as part of begin. A conflict comes back as an ordinary "not run" end.
  begin(request: Omit<Asked, "op" | "t">, output: Running["output"]) {
    const op = crypto.randomUUID();
    const run: Running = {
      begin: { ...request, t: "begin", op }, output, done: Promise.withResolvers(), from: [0, 0],
      waiting: true, cancelled: Promise.withResolvers(), sent: 0, seq: 0, pending: [],
    };
    // Encode before registering it: a command too large for the wire must not be joined later.
    const begin = encode(run.begin);
    if (!request.by) this.commands++;
    this.#open.set(op, run);
    if (this.#online) this.#link?.send(begin);
    return {
      end: run.done.promise,
      cancelled: run.cancelled.promise,
      signal: (name: string) => this.#control(run, { t: "signal", op, name, seq: ++run.seq }),
      resize: (cols: number, rows: number) => this.#control(run, { t: "resize", op, cols, rows, seq: ++run.seq }),
      // The reader of stdin waits on each write, even during a disconnect.
      write: async (bytes: Uint8Array, last = false) => {
        if (run.writing) throw new Error("input still in flight");
        for (let i = 0; i < bytes.length || (last && i === 0); i += LIMITS.dataBytes) {
          if (!this.#open.has(op)) return;
          const data = bytes.subarray(i, i + LIMITS.dataBytes);
          const message: Input = { t: "input", op, at: run.sent, last: last && i + data.length === bytes.length };
          run.sent += data.length;
          await new Promise<void>((taken) => {
            run.writing = { message, data, taken };
            if (!run.waiting) this.#send(message, data);
          });
        }
      },
    };
  }

  #control(run: Running, message: Control) {
    if (!this.#open.has(message.op)) return;
    run.pending.push(message);
    if (!run.waiting) this.#send(message);
    else if (message.t === "signal" && (message.name === "SIGTERM" || message.name === "SIGKILL") && !this.#shutdown) {
      // Cancel a pending begin now. Keep the signal queued in case the command already started.
      run.interrupted = true;
      this.#send({ t: "follow", op: message.op, from: run.from, interrupted: true });
    }
  }

  epoch = 0;
  stopping = false;

  async stop(shutdown: boolean) {
    this.epoch++;
    this.stopping = true;
    if (shutdown) this.#shutdown ??= Promise.withResolvers<void>();
    // A model call can already be waiting for the copy. Update that same gate.
    if (!shutdown) {
      for (const [n, gate] of this.#gates) {
        gate.interrupted = true;
        this.#send({ t: "gate", n, interrupted: true });
      }
    }
    const ended = Promise.all([...this.#open.values()].map((run) => {
      // A turn interrupt must leave the program's tool servers up for the next turn.
      if (run.begin.by && !shutdown) return;
      if (!shutdown) run.interrupted = true;
      this.#control(run, { t: "signal", op: run.begin.op, name: "SIGKILL", seq: ++run.seq, interrupted: run.interrupted });
      return run.done.promise;
    }));
    if (this.#shutdown) {
      if (!this.#online) this.#abandon();
      await Promise.race([ended, this.#shutdown.promise]);
    } else {
      await ended;
      if (!this.#shutdown) this.stopping = false;
    }
  }

  #receive(m: Driverward, data: Uint8Array) {
    if (m.t === "talk") {
      if (this.#online || m.at !== this.#offset) throw new Error("conversation out of order");
      if (this.#have === undefined) this.#pieces.push(data);
      this.#offset += data.length;
      return;
    }
    if (m.t === "ready") {
      if ("holder" in m && typeof m.holder === "number") {
        if (m.holder < this.#holder) throw new Error("old service holder");
        this.#holder = m.holder;
      }
      if (this.#online || m.length !== this.#offset) throw new Error("incomplete conversation");
      if (this.#have === undefined) this.#ready!.resolve({ bytes: Buffer.concat(this.#pieces), notice: m.notice });
      this.#pieces = [];
      this.#have = m.length;
      this.#resume();
      return;
    }
    if (!this.#online) throw new Error("service has not said ready");
    if (m.t === "talked") {
      const talk = this.#talk;
      if (!talk || m.length !== talk.at + talk.bytes.length) throw new Error("unexpected conversation length");
      this.#have = m.length;
      this.#talk = undefined;
      talk.saved.resolve();
      return;
    }
    if (m.t === "gated") {
      this.#gates.get(m.n)?.resolve(m);
      this.#gates.delete(m.n);
      return;
    }
    if (m.t === "refused") throw new Error(`service refused the driver: ${m.why}`);
    const { op } = m;
    const run = this.#open.get(op);
    if (!run) {
      if (m.t === "end") this.#send({ t: "saved", op });
      return;
    }
    switch (m.t) {
      case "unknown":
        // The service never got this begin. Don't start it just to interrupt it.
        if (run.interrupted) {
          this.#open.delete(op);
          run.writing?.taken();
          run.cancelled.resolve(true);
          run.done.resolve({ t: "end", op, output: run.from, result: { how: "not run", why: STOPPED } });
          break;
        }
        run.waiting = true;
        this.#send(run.begin);
        break;
      case "taken": {
        run.cancelled.resolve(false);
        run.pending = run.pending.filter((event) => event.seq > m.seq);
        const write = run.writing;
        if (write && m.input >= run.sent && (!write.message.last || m.closed)) {
          run.writing = undefined;
          write.taken();
        }
        if (run.waiting) {
          run.waiting = false;
          if (run.writing) this.#send(run.writing.message, run.writing.data);
          for (const event of run.pending) this.#send(event);
        }
        break;
      }
      case "output": {
        const stream = m.fd === 1 ? 0 : 1;
        const chunk = fresh(m.at, data, run.from[stream]);
        if (!chunk) this.#send({ t: "follow", op, from: run.from, interrupted: run.interrupted });
        else if (chunk.length) {
          run.from[stream] += chunk.length;
          run.output(m.fd, chunk);
        }
        break;
      }
      case "end":
        if (m.output.some((size, i) => size > run.from[i]!)) {
          this.#send({ t: "follow", op, from: run.from, interrupted: run.interrupted });
          return;
        }
        this.#open.delete(op);
        this.#send({ t: "saved", op });
        const write = run.writing;
        run.writing = undefined;
        write?.taken();
        run.cancelled.resolve(m.result.how === "not run" && m.result.why === STOPPED);
        run.done.resolve(m);
    }
  }
}
