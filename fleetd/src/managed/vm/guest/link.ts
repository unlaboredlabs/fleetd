// The machine's end of the one stream to our service (../../../shared/managed/machine.ts says what it carries). The
// server below passes the stream's bytes on unread, and the machine takes it on a port that is its own: no box has
// a way to it, so nothing in a box asks a question here or opens a channel.
//
// This only speaks the stream: the questions are done by ./agents.ts, which also says where a channel to a pair
// ends. A channel names its pair in what opens it, and that name is never a box's word: the service gives it for
// its own channels, and the machine gives it for a pair's (from the socket the connection came in on).
import { Duplex } from "node:stream";
import { CHUNK, Mux, NODE_CHANNELS, type Target as MuxTarget } from "../../../node/sandbox/mux.ts";
import { ENDS, UNANSWERED, type Door, type End, type Folder, type Make, type PairName, type Secret, type Space } from "../../../shared/managed/machine.ts";
import { receive } from "../../hands/socket.ts";

/** What does the questions, and has the pairs' ends. */
export type Asked = {
  pairs(): PairName[];
  space?(): Space;
  /** Once it is there, how long its folder took if this made one. */
  make(make: Make): Promise<number | void>;
  end(pair: PairName): Promise<void>;
  secrets(pair: PairName, values: Secret[]): void;
  /** The workspace's private network in the pair's command box, on with its suffix or off. */
  tailnet(pair: PairName, suffix: string | null): Promise<void>;
  /** A stream from the service is there. */
  joined(): void;
  /** The machine's end of a channel to one end of a pair. Undefined (no such pair, no such end) ends the channel. */
  open(pair: PairName, to: End): Duplex | undefined;
};

export type Link = {
  /** A stream from the service. It takes the place of the one before, whose channels end with it. */
  join(stream: Duplex): void;
  /** A connection a pair made towards the service, `near` the machine's end of it: false, and ended, while no stream is.
   * One with a model call waits instead, up to `waitMs`, until the service takes it (`MODEL_WAIT_MS`). */
  door(pair: PairName, to: Door, near: Duplex): boolean;
};

/**
 * A model call waits this long for the service to take it, then its connection is ended and the program's driver says
 * so. While a workspace changes instances the service refuses its calls, or there is no stream, or one that no instance
 * took yet, and Codex and Antigravity end their turn on a refusal. Only a call that no instance read goes again: one
 * whose stream was cut after it was sent may have reached the model. Shorter than the silence that has an agent stopped
 * as stuck (hub/watchdog/rules.ts).
 */
const MODEL_WAIT_MS = 5 * 60_000;
/** The pause before a call goes again, twice as long each time up to the most. */
const AGAIN_MS = { first: 250, most: 2_000 };
/** What of a waiting call is read meanwhile: any call whole, as the service takes none over 64 MB, so that one given up is
 * seen to end and isn't sent. */
const MODEL_AHEAD = 65 << 20;

/** The first channel number the machine gives its own channels; from NODE_CHANNELS up they are the service's. */
const FIRST = 2;

/**
 * A channel's end in pieces of at most CHUNK. The stream counts a piece against its channel's window only once it
 * is sent whole, so with pieces this small never more than the window and one frame is on its way unacknowledged:
 * what the service lets a machine have before it cuts the stream.
 */
class Pieces extends Duplex {
  /** `ahead`: how much of it is read before the stream takes it, when more than a stream's own. */
  constructor(readonly inner: Duplex, ahead?: number) {
    super({ readableHighWaterMark: ahead });
    inner.on("data", (chunk: Buffer) => {
      let more = true;
      for (let at = 0; at < chunk.length; at += CHUNK) more = this.push(chunk.subarray(at, at + CHUNK));
      if (!more) inner.pause();
    });
    inner.on("end", () => this.push(null));
    inner.on("error", () => this.destroy());
    // An end that closed after saying all it had is read to its last byte first.
    inner.on("close", () => inner.readableEnded || this.destroy());
  }
  override _read(): void {
    this.inner.resume();
  }
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    this.inner.write(chunk, done);
  }
  override _final(done: (error?: Error | null) => void): void {
    this.inner.end(() => done());
  }
  override _destroy(error: Error | null, done: (error?: Error | null) => void): void {
    this.inner.destroy();
    done(error);
  }
}

/** A question to the model. One whose connection ends before any byte of an answer is told so: its asker can't tell that
 * from an answer that broke in its first line (../../driver/model.ts). */
class Question extends Pieces {
  #answered = false;
  override _write(chunk: Buffer, encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    this.#answered = true;
    super._write(chunk, encoding, done);
  }
  override _final(done: (error?: Error | null) => void): void {
    this.#unanswered();
    super._final(done);
  }
  override _destroy(error: Error | null, done: (error?: Error | null) => void): void {
    if (this.#answered || this.inner.destroyed) return super._destroy(error, done);
    this.#unanswered();
    // What is left of the question is read, as closing over it could drop the word.
    this.inner.removeAllListeners("data").resume().end();
    done(error);
  }
  #unanswered(): void {
    if (!this.#answered) this.inner.write(`HTTP/1.1 502 Bad Gateway\r\n${UNANSWERED}: 1\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`);
    this.#answered = true;
  }
}

/**
 * Two ends of one stream in memory: what one writes the other reads, no faster than it reads it, and the end of one
 * is the end of the other. An end that closed after saying all it had leaves the other to read it to its last byte.
 */
export function ends(): [Duplex, Duplex] {
  class End extends Duplex {
    other!: End;
    /** A write of the other end's that waits until this one is read further. */
    held?: () => void;
    private go(): void {
      const held = this.held;
      this.held = undefined;
      held?.();
    }
    override _read(): void {
      this.go();
    }
    override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
      if (this.other.destroyed) done(new Error("the other end is gone"));
      else if (this.other.push(chunk)) done();
      else this.other.held = done;
    }
    override _final(done: (error?: Error | null) => void): void {
      this.other.push(null);
      done();
    }
    override _destroy(error: Error | null, done: (error?: Error | null) => void): void {
      this.go();
      if (!this.writableFinished) this.other.destroy();
      done(error);
    }
  }
  const [a, b] = [new End(), new End()];
  [a.other, b.other] = [b, a];
  return [a, b];
}

/** The most a channel's first line holds: a program's start has its settings and its prompt. */
const FIRST_LINE = 16 << 20;
/** A channel's first line, and what came after it in the same piece. The channel is left paused. */
export function firstLine(near: Duplex): Promise<{ line: string; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    const before: Buffer[] = [];
    let size = 0;
    const none = () => reject(new Error("the channel ended before its first line"));
    const take = (chunk: Buffer) => {
      const at = chunk.indexOf(10);
      size += at < 0 ? chunk.length : at;
      if (size > FIRST_LINE) return near.destroy();
      if (at < 0) return void before.push(chunk);
      near.off("data", take).off("close", none).pause();
      resolve({ line: Buffer.concat([...before, chunk.subarray(0, at)]).toString(), rest: chunk.subarray(at + 1) });
    };
    near.on("data", take).on("close", none).on("error", () => {});
  });
}

/** One end of a channel as the link a driver or a helper speaks on: whole messages out, any pieces in. */
export function linked(near: Duplex) {
  let over = false;
  near.on("error", () => {});
  return {
    // While the stream is behind, whoever sends is held: a helper with many files to tell of waits here.
    send: (bytes: Uint8Array): void | Promise<void> => {
      if (near.writableEnded || near.destroyed || near.write(bytes)) return;
      return new Promise<void>((resolve) => {
        const go = () => {
          near.off("drain", go).off("close", go);
          resolve();
        };
        near.once("drain", go).once("close", go);
      });
    },
    close: () => {
      near.removeAllListeners("data").resume();
      near.end();
    },
    listen: (on: { bytes(chunk: Uint8Array): void | Promise<void>; closed(): void }) => {
      const closed = () => {
        if (over) return;
        over = true;
        on.closed();
      };
      near.on("end", closed).on("close", closed);
      receive(near, on.bytes);
    },
  };
}

const named = (q: Record<string, unknown>): PairName => {
  if (typeof q.agent !== "string" || !Number.isSafeInteger(q.make) || (q.make as number) < 1) throw new Error("a pair is named by its agent and the number of its making");
  return { agent: q.agent, make: q.make as number };
};
const secrets = (value: unknown, what: string): Secret[] => {
  const pair = (each: unknown) => Array.isArray(each) && each.length === 2 && each.every((word) => typeof word === "string");
  if (!Array.isArray(value) || !value.every(pair)) throw new Error(`${what}: a list of names with their values`);
  return value as Secret[];
};

export function link(asked: Asked, waitMs = MODEL_WAIT_MS): Link {
  let mux: Mux | undefined;
  /** The stream that asked something. Until one did it may have reached no instance, and is cut with nothing on it read. */
  let taken: Mux | undefined;
  let next = FIRST;
  const answer = async (q: Record<string, unknown>): Promise<unknown> => {
    if (q.ask === "pairs") return q.pauseModels === true ? { pairs: asked.pairs(), modelsPaused: true } : asked.pairs();
    if (q.ask === "make") {
      if (typeof q.program !== "string") throw new Error("program: its name");
      if (q.memoryMb !== undefined && !(Number.isSafeInteger(q.memoryMb) && (q.memoryMb as number) > 0)) throw new Error("memoryMb: a whole number of megabytes");
      if (typeof q.disk !== "string" || !q.disk) throw new Error("disk: its name");
      if (q.base !== undefined && !(Number.isSafeInteger(q.base) && (q.base as number) >= 0)) throw new Error("base: a lot's number");
      // What the folder is made of is checked by what makes it.
      if (q.folder !== undefined && (q.folder === null || typeof q.folder !== "object")) throw new Error("folder: a repository at a commit");
      // Which places there are is for what makes the pair to say.
      if (q.work !== undefined && typeof q.work !== "string") throw new Error("work: where its folder shows");
      const folderMs = await asked.make({
        ...named(q),
        program: q.program,
        memoryMb: q.memoryMb as number | undefined,
        secrets: q.secrets === undefined ? undefined : secrets(q.secrets, "secrets"),
        disk: q.disk,
        base: q.base as number | undefined,
        folder: q.folder as Folder | undefined,
        work: q.work,
      });
      if (typeof folderMs === "number") return { folderMs };
    } else if (q.ask === "end") await asked.end(named(q));
    else if (q.ask === "secrets") asked.secrets(named(q), secrets(q.values, "values"));
    else if (q.ask === "tailnet") {
      if (q.suffix !== null && !(typeof q.suffix === "string" && /^[a-z0-9.-]{0,253}$/i.test(q.suffix))) throw new Error("suffix: a domain, or null");
      await asked.tailnet(named(q), q.suffix);
    } else throw new Error("a machine isn't asked that");
    return true;
  };
  return {
    join(stream) {
      mux?.close("a newer stream took its place");
      let paused = false;
      const mine: Mux = new Mux(stream, {
        // An answer for a stream that is gone goes nowhere: the service asks again on the next.
        control: (q) => {
          // From this reply on, even a later question cannot reopen the departing stream to model calls.
          if (q.ask === "pairs" && q.pauseModels === true) paused = true;
          taken = paused ? undefined : mine;
          void answer(q).then(
            (ok) => mine.control({ id: q.id, ok, ...asked.space?.() }),
            (error: Error & { why?: string }) => mine.control({ id: q.id, error: error.message, ...asked.space?.(), ...(error.why ? { why: error.why } : {}) }),
          );
        },
        open: (channel, target) => {
          const to = target as unknown as Record<string, unknown> | null;
          if (channel < NODE_CHANNELS || to === null || typeof to !== "object" || !ENDS.includes(to.to as End)) return undefined;
          let near: Duplex | undefined;
          try {
            near = asked.open(named(to), to.to as End);
          } catch {
            // Named as no pair is: the same as one that isn't there.
          }
          return near && new Pieces(near);
        },
        closed: () => {
          if (mux === mine) mux = undefined;
        },
      });
      mux = mine;
      next = FIRST;
      asked.joined();
    },
    door(pair, to, near) {
      const target = { agent: pair.agent, make: pair.make, to } as unknown as MuxTarget;
      if (to !== "model") {
        if (!mux) {
          near.destroy();
          return false;
        }
        mux.open(next++, target, new Pieces(near));
        return true;
      }
      const end = new Question(near, MODEL_AHEAD);
      const until = Date.now() + waitMs;
      const ask = (pause: number) => {
        // The program stopped, or gave the call up.
        if (near.destroyed || near.readableEnded) return void end.destroy();
        const again = (sent?: Buffer) => {
          if (Date.now() + pause > until) return void end.destroy();
          if (sent?.length) end.unshift(sent);
          setTimeout(() => ask(Math.min(pause * 2, AGAIN_MS.most)), pause);
        };
        if (!mux || mux !== taken) return again();
        mux.open(next++, target, end, again);
      };
      ask(AGAIN_MS.first);
      return true;
    },
  };
}
