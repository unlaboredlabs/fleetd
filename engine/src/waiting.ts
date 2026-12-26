// Sockets that have not shown their credential yet: a machine's link before its welcome, an app's socket before its
// key. Whoever knows a team's name can open them, so they count against no team: an instance holds them under caps
// of their own, which a team's signed-in clients never share. Every machine's link waits for its hello, so no one
// person may fill the instance's places: they are capped per address (an IPv6 /64, with src/pair/limiter.ts's
// `bucket`), per IPv6 /48 (one home line or one server's delegation holds thousands of /64s), and in all far above
// what one prefix can hold.
//
// What a waiting socket costs: about 10 KiB while it only waits (test/waiting.test.ts measures it). Each lives at
// most until its area's deadline (10 s), and a message it completes before its credential is closed unread past
// WAITING_FRAME_BYTES. Bun has one message limit per server and takes no other at a message's header, so one message
// it hasn't finished sending is held, up to the frame's limit: an address can make an instance hold at most
// MAX_WAITING_PER_ADDRESS of those, a /48 MAX_WAITING_PER_PREFIX, and many prefixes no more than they can upload
// within the deadline.
import { bucket } from "./pair/limiter.ts";

/**
 * Waiting sockets from one address on one instance. After a drain every machine behind an office's NAT dials again
 * at once: a node redials every 250 ms for a minute on 1012 and backs off after any other refusal, so a few more than
 * this get in at the next try, as the first ones are welcomed within a round trip.
 */
export const MAX_WAITING_PER_ADDRESS = 16;
/** Waiting sockets from one IPv6 /48 on one instance: four /64s at their cap. */
export const MAX_WAITING_PER_PREFIX = 64;
/** Waiting sockets on one instance, from every address: 256 /48s' worth, about 170 MiB while they only wait. */
export const MAX_WAITING = 16_384;
/** The largest message a waiting socket may send: a hello and an `auth` frame are well under 4 KiB. */
export const WAITING_FRAME_BYTES = 64 << 10;

export type WaitingCaps = { perAddress: number; perPrefix: number; total: number };

/** The /48 an IPv6 bucket (`a:b:c:d::/64`) is in, as `bucket` writes it; none for IPv4, counted address by address. */
const prefixOf = (key: string): string | undefined => (key.includes(":") ? `${key.split(":").slice(0, 3).join(":")}::/48` : undefined);

/** One instance's waiting sockets, counted by address and by /48. */
export class Waiting {
  private readonly by = new Map<string, number>();
  private all = 0;

  constructor(private readonly caps: WaitingCaps = { perAddress: MAX_WAITING_PER_ADDRESS, perPrefix: MAX_WAITING_PER_PREFIX, total: MAX_WAITING }) {}

  /** Takes a place for a socket from `remote`: its bucket, or why there is none. Each taken place is given back once. */
  take(remote: string): { bucket: string } | { refused: string } {
    const key = bucket(remote, 64);
    const prefix = prefixOf(key);
    if ((this.by.get(key) ?? 0) >= this.caps.perAddress) return { refused: "Too many sockets from this address are waiting for their key." };
    if (prefix !== undefined && (this.by.get(prefix) ?? 0) >= this.caps.perPrefix) return { refused: "Too many sockets from this network are waiting for their key." };
    if (this.all >= this.caps.total) return { refused: "Too many sockets are waiting for their key on this instance." };
    for (const counted of prefix === undefined ? [key] : [key, prefix]) this.by.set(counted, (this.by.get(counted) ?? 0) + 1);
    this.all++;
    return { bucket: key };
  }

  give(key: string): void {
    const prefix = prefixOf(key);
    for (const counted of prefix === undefined ? [key] : [key, prefix]) {
      const left = (this.by.get(counted) ?? 0) - 1;
      if (left > 0) this.by.set(counted, left);
      else this.by.delete(counted);
    }
    this.all = Math.max(0, this.all - 1);
  }
}
