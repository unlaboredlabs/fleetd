// A stand-in for our service's end of a machine's stream, for the checks: it asks the questions of
// ../../../shared/managed/machine.ts, opens channels to a pair's ends, and takes the channels a pair opens.
import { Duplex } from "node:stream";
import { Mux, NODE_CHANNELS, type Target as MuxTarget } from "../../../node/sandbox/mux.ts";
import type { Target } from "../../../shared/managed/machine.ts";

/** Two ends of one stream in memory: what one writes the other reads, and its end is the other's. */
export function ends(): [Duplex, Duplex] {
  const end = (other: () => Duplex): Duplex =>
    new Duplex({
      read() {},
      write(chunk: Buffer, _encoding, done) {
        other().push(chunk);
        done();
      },
      final(done) {
        other().push(null);
        done();
      },
    });
  const a: Duplex = end(() => b);
  const b: Duplex = end(() => a);
  return [a, b];
}

/** All a channel says until it ends. */
export async function said(channel: Duplex): Promise<string> {
  let text = "";
  for await (const chunk of channel) text += String(chunk);
  return text;
}

export function service(stream: Duplex, door: (target: Target, channel: Duplex) => void = () => {}) {
  const asked = new Map<number, PromiseWithResolvers<unknown>>();
  const closed = Promise.withResolvers<string>();
  let id = 0;
  let next = NODE_CHANNELS;
  const mux = new Mux(stream, {
    control: (answer) => {
      const waiting = asked.get(answer.id as number);
      asked.delete(answer.id as number);
      if (typeof answer.error === "string") waiting?.reject(new Error(answer.error));
      else waiting?.resolve(answer.ok);
    },
    open: (_channel, target) => {
      const [near, far] = ends();
      door(target as unknown as Target, near);
      return far;
    },
    closed: (why) => {
      closed.resolve(why);
      for (const waiting of asked.values()) waiting.reject(new Error(`the stream was cut: ${why}`));
    },
  });
  return {
    /** Why the stream ended, once it has. */
    closed: closed.promise,
    cut: () => mux.close("cut"),
    ask<T = unknown>(question: Record<string, unknown>): Promise<T> {
      const waiting = Promise.withResolvers<unknown>();
      asked.set(++id, waiting);
      mux.control({ ...question, id });
      return waiting.promise as Promise<T>;
    },
    /** What the question is refused with, or "answered". */
    refused(question: Record<string, unknown>): Promise<string> {
      return this.ask(question).then(() => "answered", (error: Error) => error.message);
    },
    /** A channel opened with `target`, under one of the service's numbers unless another is given. */
    open(target: unknown, channel = next++): Duplex {
      const [near, far] = ends();
      mux.open(channel, target as MuxTarget, far);
      return near;
    },
    /** Says `text` on a new channel and ends it: all that comes back. */
    talk(target: unknown, text = "", channel?: number): Promise<string> {
      const near = this.open(target, channel);
      near.end(text);
      return said(near);
    },
  };
}
