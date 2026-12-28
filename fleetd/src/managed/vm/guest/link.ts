// The machine's end of the one stream to our service (../../../shared/managed/machine.ts says what it carries). The
// server below passes the stream's bytes on unread, and the machine takes it on a port that is its own: no box has
// a way to it, so nothing in a box asks a question here or opens a channel.
//
// This only speaks the stream: the questions are done by ./agents.ts, which also says where a channel to a pair
// ends. A channel names its pair in what opens it, and that name is never a box's word: the service gives it for
// its own channels, and the machine gives it for a pair's (from the socket the connection came in on).
import { Duplex } from "node:stream";
import { CHUNK, Mux, NODE_CHANNELS, type Target as MuxTarget } from "../../../node/sandbox/mux.ts";
import { ENDS, type Door, type End, type Make, type PairName } from "../../../shared/managed/machine.ts";

/** What does the questions, and has the pairs' ends. */
export type Asked = {
  pairs(): PairName[];
  make(make: Make): Promise<void>;
  end(pair: PairName): Promise<void>;
  secrets(pair: PairName, values: string[]): void;
  /** The machine's end of a channel to one end of a pair. Undefined (no such pair, no such end) ends the channel. */
  open(pair: PairName, to: End): Duplex | undefined;
};

export type Link = {
  /** A stream from the service. It takes the place of the one before, whose channels end with it. */
  join(stream: Duplex): void;
  /** A connection a pair made towards the service, `near` the machine's end of it: ended at once while no stream is. */
  door(pair: PairName, to: Door, near: Duplex): void;
};

/** The first channel number the machine gives its own channels; from NODE_CHANNELS up they are the service's. */
const FIRST = 2;

/**
 * A channel's end in pieces of at most CHUNK. The stream counts a piece against its channel's window only once it
 * is sent whole, so with pieces this small never more than the window and one frame is on its way unacknowledged:
 * what the service lets a machine have before it cuts the stream.
 */
class Pieces extends Duplex {
  constructor(readonly inner: Duplex) {
    super();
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

const named = (q: Record<string, unknown>): PairName => {
  if (typeof q.agent !== "string" || !Number.isSafeInteger(q.make) || (q.make as number) < 1) throw new Error("a pair is named by its agent and the number of its making");
  return { agent: q.agent, make: q.make as number };
};
const strings = (value: unknown, what: string): string[] => {
  if (!Array.isArray(value) || value.some((each) => typeof each !== "string")) throw new Error(`${what}: a list of strings`);
  return value as string[];
};

export function link(asked: Asked): Link {
  let mux: Mux | undefined;
  let next = FIRST;
  const answer = async (q: Record<string, unknown>): Promise<unknown> => {
    if (q.ask === "pairs") return asked.pairs();
    if (q.ask === "make") {
      if (typeof q.program !== "string") throw new Error("program: its name");
      if (q.memoryMb !== undefined && !(Number.isSafeInteger(q.memoryMb) && (q.memoryMb as number) > 0)) throw new Error("memoryMb: a whole number of megabytes");
      await asked.make({ ...named(q), program: q.program, memoryMb: q.memoryMb as number | undefined, secrets: q.secrets === undefined ? undefined : strings(q.secrets, "secrets") });
    } else if (q.ask === "end") await asked.end(named(q));
    else if (q.ask === "secrets") asked.secrets(named(q), strings(q.values, "values"));
    else throw new Error("a machine isn't asked that");
    return true;
  };
  return {
    join(stream) {
      mux?.close("a newer stream took its place");
      const mine: Mux = new Mux(stream, {
        // An answer for a stream that is gone goes nowhere: the service asks again on the next.
        control: (q) => void answer(q).then(
          (ok) => mine.control({ id: q.id, ok }),
          (error: Error) => mine.control({ id: q.id, error: error.message }),
        ),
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
    },
    door(pair, to, near) {
      if (!mux) return void near.destroy();
      mux.open(next++, { agent: pair.agent, make: pair.make, to } as unknown as MuxTarget, new Pieces(near));
    },
  };
}
