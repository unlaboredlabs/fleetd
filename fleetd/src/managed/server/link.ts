// The server's link to the service. The service makes it by running `fleetd-server join` on the server with one line
// on its standard input: where to dial, the server's id, its secret, and for a rented server how long it stays. That line is kept in a file of root's in memory
// and nowhere else: never in an argument, the environment or a log, and no machine's user can read it.
//
// The server dials out, over TLS, and nothing on it listens. One binary WebSocket message is one message of
// ../../shared/managed/server.ts. A dial answered with 401, or a link closed with 4401, says this server is no longer
// the service's: it switches itself off. Any other end is dialed again, at once and then with growing waits, and a
// message that can't be read ends the link it came on. The next dial says in CLOSED_WHY why the last link ended, as
// nobody at the service can read this server's own log.
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import WebSocket from "ws";
import { type Poolward, type Serverward, serverward } from "../../shared/managed/server.ts";
import { BadMessage, encode, ID, Reader } from "../../shared/managed/wire.ts";

export type Link = {
  url: string;
  server: string;
  secret: string;
  /** A rented server's: it stays this long after it is joined, unless a `stay` order says otherwise. */
  stayMs?: number;
};

/** Reads `join`'s line. What it throws says what is wrong, and nothing of the line. */
export function readLine(line: string): Link {
  let link: Partial<Link>;
  let url: URL;
  try {
    link = JSON.parse(line) as Partial<Link>;
    url = new URL(String(link.url));
  } catch {
    throw new Error("the line isn't JSON with a url, a server and a secret");
  }
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  if (url.protocol !== "wss:" && !(url.protocol === "ws:" && local)) throw new Error("the url isn't a wss:// one");
  if (typeof link.server !== "string" || !ID.test(link.server)) throw new Error("the server isn't an id");
  if (typeof link.secret !== "string" || !/^[\x21-\x7e]{1,512}$/.test(link.secret)) throw new Error("the secret isn't one line of at most 512 printable characters");
  if (link.stayMs !== undefined && !(Number.isSafeInteger(link.stayMs) && link.stayMs > 0)) throw new Error("stayMs isn't a whole number of milliseconds");
  return { url: url.href, server: link.server, secret: link.secret, ...(link.stayMs === undefined ? {} : { stayMs: link.stayMs }) };
}

/** Keeps it for the program, in place of an earlier one, with when it came on the server's clock. */
export function keepLink(path: string, link: Link, at: number): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  writeFileSync(`${path}.new`, JSON.stringify({ ...link, at }), { mode: 0o600 });
  renameSync(`${path}.new`, path);
}

/** Until when the kept line lets the server stay, on that clock: null for a server of our own, which it gives no
 * time, and nothing when no line is kept. */
export function keptStay(path: string): number | null | undefined {
  const kept = keptLink(path);
  if (!kept) return undefined;
  return kept.link.stayMs === undefined ? null : Number((JSON.parse(kept.raw) as { at: number }).at) + kept.link.stayMs;
}

export function keptLink(path: string): { raw: string; link: Link } | undefined {
  try {
    const raw = readFileSync(path, "utf8");
    return { raw, link: readLine(raw) };
  } catch {
    return undefined;
  }
}

/** Dialed again at once after a link ends, then after these waits, the last one for good. */
const WAITS_MS = [0, 500, 1_000, 2_000, 4_000, 8_000, 10_000];
/** A link that held this long was a good one: the next dial is at once again. */
const HELD_MS = 10_000;
const PING_MS = 10_000;
/** With no word for this long, not even to a ping, the link is dead though nothing closed it. One that is held hears
 * nothing because it doesn't listen. So is one whose other side is stuck for this long (`Dial.stuckAt`). */
const SILENT_MS = 30_000;
/** The header of a dial that says why the link before it ended, in words of this program's. */
export const CLOSED_WHY = "x-fleetd-closed";
const OPEN = 1;

/** How long ago that was. */
export const seconds = (at: number): string => `${Math.round((Date.now() - at) / 1000)} s`;

/** A link that is open. */
export type Open = {
  send(bytes: Uint8Array): void;
  /** How many bytes of what was sent the other end hasn't taken yet. */
  waiting(): number;
  /** Stops what comes in, so the other end is held back, and lets it come again. */
  hold(): void;
  go(): void;
  close(code: number, why: string): void;
};

export type Dial = {
  /** Where to, read before each dial. Nothing: there is nowhere yet. */
  to(): { url: string; bearer: string } | undefined;
  opened(link: Open): void;
  message(data: Uint8Array, binary: boolean): void;
  /** Of a link that was open. */
  closed(): void;
  /** Since when what came in waits on this side without anything moving there, if it does. A ping says nothing of that. */
  stuckAt?(): number | undefined;
  /** What a link that ends still had, in a few words: `silent` is said of one given up as stuck. */
  state?(): { silent: string; now: string };
  /** 401 or 4401. True: that is final, nothing is dialed after it. */
  refused(): boolean;
  log(line: string): void;
};

/** Keeps one WebSocket open to wherever `to` says. `again` drops it for a new dial at once. */
export function dial(on: Dial, silentMs = SILENT_MS): { again(): void; end(): void } {
  let socket: WebSocket | undefined;
  let timer: Timer | undefined;
  let tries = 0;
  let ended = false;
  /** Why the last link that was open ended, until a later one is open. */
  let last: { why: string; at: number } | undefined;
  const soon = () => {
    if (!ended) timer = setTimeout(open, WAITS_MS[Math.min(tries++, WAITS_MS.length - 1)]);
  };
  const open = () => {
    timer = undefined;
    const to = on.to();
    if (!to) return soon();
    const why = last && `${last.why}; closed ${seconds(last.at)} ago`.replace(/[^\x20-\x7e]/g, "?").slice(0, 400);
    const ws = new WebSocket(to.url, { headers: { authorization: `Bearer ${to.bearer}`, ...(why && { [CLOSED_WHY]: why }) } });
    socket = ws;
    let since: number | undefined;
    let heard = Date.now();
    let over = false;
    let held = false;
    /** The first reason counts: what follows from it isn't one. */
    let ending: string | undefined;
    const pings = setInterval(() => {
      const stuckAt = since === undefined ? undefined : on.stuckAt?.();
      const stuck = stuckAt !== undefined && Date.now() - stuckAt >= silentMs;
      if (stuck || (!held && Date.now() - heard >= silentMs)) {
        ending ??= stuck ? `${on.state!().silent} for ${seconds(stuckAt)}` : `the service said nothing for ${seconds(heard)}`;
        ws.terminate();
      } else if (ws.readyState === OPEN) ws.ping();
    }, Math.min(PING_MS, silentMs / 3));
    const end = (refused: boolean, by: string) => {
      if (over) return;
      over = true;
      clearInterval(pings);
      if (socket === ws) socket = undefined;
      if (since !== undefined) {
        const state = on.state?.().now;
        last = { why: `${ending ?? by}; open ${seconds(since)}${state ? `; ${state}` : ""}`, at: Date.now() };
        if (Date.now() - since >= HELD_MS) tries = 0;
        on.closed();
      }
      if (!refused || !on.refused()) return soon();
      ended = true;
    };
    ws.on("unexpected-response", (_, answer) => {
      if (answer.statusCode === 401) end(true, "");
      else on.log(`link: the dial was answered with ${answer.statusCode}`);
    });
    ws.on("open", () => {
      since = heard = Date.now();
      last = undefined;
      on.opened({
        send: (bytes) => void (ws.readyState === OPEN && ws.send(bytes)),
        waiting: () => ws.bufferedAmount,
        hold() {
          if (held) return;
          ws.pause();
          held = true;
        },
        go() {
          if (held) ws.resume();
          held = false;
          heard = Date.now();
        },
        close(code, why) {
          ending ??= why;
          ws.close(code);
        },
      });
    });
    ws.on("pong", () => void (heard = Date.now()));
    ws.on("message", (data, binary) => {
      heard = Date.now();
      on.message(data, binary);
    });
    // Bun's words for it name the address and why, never a header.
    ws.on("error", (e) => on.log(`link: ${e.message}`));
    ws.on("close", (code) => end(code === 4401, `it was cut or closed from outside (${code})`));
  };
  soon();
  return {
    again() {
      tries = 0;
      if (socket) socket.close();
      else if (timer) {
        clearTimeout(timer);
        soon();
      }
    },
    end() {
      ended = true;
      clearTimeout(timer);
      socket?.close();
    },
  };
}

export type ServerLink = {
  /** With the server's id, as the line names it. */
  opened(server: string, send: (message: Poolward) => void): void;
  order(message: Serverward): void;
  closed(): void;
  /** The service no longer knows this server. */
  gone(): void;
  log(line: string): void;
};

/** The link of the server whose line is kept at `path`. A new line there is dialed within a second. */
export function serverLink(path: string, on: ServerLink): { end(): void } {
  let dialed: string | undefined;
  let server = "";
  let shut: Open["close"] = () => {};
  const dialing = dial({
    to() {
      const kept = keptLink(path);
      dialed = kept?.raw;
      server = kept?.link.server ?? "";
      return kept && { url: kept.link.url, bearer: `${kept.link.server}.${kept.link.secret}` };
    },
    opened(link) {
      shut = (code, why) => link.close(code, why);
      on.opened(server, (message) => link.send(encode(message)));
    },
    message(data, binary) {
      let order: Serverward;
      try {
        const all = binary ? new Reader(serverward).push(data) : [];
        if (all.length !== 1) throw new BadMessage("not one message");
        order = all[0]!.message;
      } catch (e) {
        on.log(`link: closed for a message that can't be read (${(e as Error).message})`);
        return shut(1002, "a message that can't be read");
      }
      on.order(order);
    },
    closed: on.closed,
    // A refusal of a line that was replaced meanwhile says nothing of the new one.
    refused() {
      if (keptLink(path)?.raw !== dialed) return false;
      on.gone();
      return true;
    },
    log: on.log,
  });
  const watch = setInterval(() => {
    if (keptLink(path)?.raw !== dialed) dialing.again();
  }, 1_000);
  return {
    end() {
      clearInterval(watch);
      dialing.end();
    },
  };
}
