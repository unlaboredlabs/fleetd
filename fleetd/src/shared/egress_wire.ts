// The frames of a browser exit's one WebSocket (node/egress, the workspace's `/egress/<token>`): many TCP streams of a
// browser session on fleetd's computers, out through the person's own machine (browser/egress.ts). Each binary message
// is one frame: [u8 type][u32 stream, big-endian][payload].
//
// - OPEN, workspace → machine: payload `host:port` (`[v6]:port` for an IPv6 literal). The machine checks it and
//   connects, then answers OPENED, or CLOSE with why.
// - DATA, either way: the stream's bytes, never more than the window the other side gave (`WINDOW` to start).
// - CREDIT, either way: payload u32, how many more bytes the sender of it takes: sent as it consumes, once half a
//   window is consumed and not yet credited.
// - END, either way: no more DATA from its sender (a half-close); the other way stays open.
// - CLOSE, either way: the stream is over; payload a plain reason, utf8, perhaps empty.

export const OPEN = 1;
export const OPENED = 2;
export const DATA = 3;
export const CLOSE = 4;
export const CREDIT = 5;
export const END = 6;

export type FrameType = typeof OPEN | typeof OPENED | typeof DATA | typeof CLOSE | typeof CREDIT | typeof END;

/** Each side's starting window per stream: bytes the other may send before a CREDIT. */
export const WINDOW = 256 * 1024;
/** The largest DATA payload. */
export const CHUNK = 64 * 1024;
/** The most streams one socket carries at once. */
export const MAX_STREAMS = 256;
/** The machine closes the socket after this long with no streams. */
export const IDLE_MS = 60_000;

export type Frame = { type: FrameType; stream: number; payload: Uint8Array };

export function encode(type: FrameType, stream: number, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  const out = new Uint8Array(5 + payload.length);
  const view = new DataView(out.buffer);
  view.setUint8(0, type);
  view.setUint32(1, stream >>> 0);
  out.set(payload, 5);
  return out;
}

/** A frame, or undefined when `bytes` isn't one. */
export function decode(bytes: Uint8Array): Frame | undefined {
  if (bytes.length < 5) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const type = view.getUint8(0);
  if (type < OPEN || type > END) return undefined;
  return { type: type as FrameType, stream: view.getUint32(1), payload: bytes.subarray(5) };
}

export const u32 = (n: number): Uint8Array => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n >>> 0);
  return out;
};

export const readU32 = (payload: Uint8Array): number | undefined =>
  payload.length === 4 ? new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0) : undefined;

/** `host:port` as OPEN carries it. */
export const target = (host: string, port: number): string => `${host.includes(":") ? `[${host}]` : host}:${port}`;

/** OPEN's payload read back; undefined when it names no host and port. A name may hold underscores, as real
 * subdomains do (`my_app.example.com`): browsers reach them. */
export function parseTarget(text: string): { host: string; port: number } | undefined {
  const m = /^(?:\[([0-9A-Fa-f:.]{2,45})\]|([A-Za-z0-9._-]{1,253})):(\d{1,5})$/.exec(text);
  if (!m) return undefined;
  const port = Number(m[3]);
  if (port < 1 || port > 65535) return undefined;
  return { host: m[1] ?? m[2]!, port };
}
