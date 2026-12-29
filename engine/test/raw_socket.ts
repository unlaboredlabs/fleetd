// A WebSocket client written on a TCP socket, for what a browser's or Bun's client won't do: send a frame's header
// and only part of it, or a frame far larger than it would buffer, from one small piece sent again and again. It
// reads the server's frames only far enough to know its text frames and its close.
import type { Socket } from "bun";
import { BASE_DOMAIN } from "./harness.ts";

export type RawSocket = {
  /** The upgrade's status: 101, or the refusal's. */
  status: number;
  /** The refusal's body when not 101. */
  body: string;
  /** The server's text frames so far. */
  texts: string[];
  /** The server's close frame, or 1006 when the connection ended without one. */
  closed: Promise<{ code: number; reason: string }>;
  /** A binary frame's header (FIN, masked with a zero key) for `length` bytes, then `body`'s bytes, sent `times` times. */
  frame(length: number, body?: Uint8Array, times?: number): Promise<void>;
  end(): void;
};

function header(length: number): Uint8Array {
  // A zero mask leaves the payload as it is.
  if (length < 126) return Uint8Array.of(0x82, 0x80 | length, 0, 0, 0, 0);
  if (length < 65536) return Uint8Array.of(0x82, 0x80 | 126, length >> 8, length & 0xff, 0, 0, 0, 0);
  const out = new Uint8Array(14);
  out[0] = 0x82;
  out[1] = 0x80 | 127;
  new DataView(out.buffer).setBigUint64(2, BigInt(length));
  return out;
}

export async function rawSocket(port: number, path: string, teamName: string, headers: Record<string, string> = {}): Promise<RawSocket> {
  let buffered = Buffer.alloc(0);
  let upgraded = false;
  let answered: (value: { status: number; body: string }) => void = () => {};
  const answer = new Promise<{ status: number; body: string }>((resolve) => (answered = resolve));
  let ended: (value: { code: number; reason: string }) => void = () => {};
  const closed = new Promise<{ code: number; reason: string }>((resolve) => (ended = resolve));
  const texts: string[] = [];
  let drained: () => void = () => {};

  const read = () => {
    if (!upgraded) {
      const end = buffered.indexOf("\r\n\r\n");
      if (end < 0) return;
      const head = buffered.subarray(0, end).toString("latin1");
      const status = Number(head.split(" ")[1]);
      buffered = buffered.subarray(end + 4);
      if (status !== 101) {
        // The refusal's body comes whole: it is small, and the server closes after it.
        const length = Number(/content-length: (\d+)/i.exec(head)?.[1] ?? 0);
        if (buffered.length < length) {
          buffered = Buffer.concat([Buffer.from(`${head}\r\n\r\n`, "latin1"), buffered]);
          return;
        }
        return answered({ status, body: buffered.subarray(0, length).toString() });
      }
      upgraded = true;
      answered({ status, body: "" });
    }
    for (;;) {
      if (buffered.length < 2) return;
      const opcode = (buffered[0] as number) & 0x0f;
      let length = (buffered[1] as number) & 0x7f;
      let at = 2;
      if (length === 126) {
        if (buffered.length < 4) return;
        length = buffered.readUInt16BE(2);
        at = 4;
      } else if (length === 127) {
        if (buffered.length < 10) return;
        length = Number(buffered.readBigUInt64BE(2));
        at = 10;
      }
      if (buffered.length < at + length) return;
      const payload = buffered.subarray(at, at + length);
      buffered = buffered.subarray(at + length);
      if (opcode === 1) texts.push(payload.toString());
      if (opcode === 8) ended({ code: payload.length >= 2 ? payload.readUInt16BE(0) : 1005, reason: payload.subarray(2).toString() });
    }
  };

  const socket: Socket<undefined> = await Bun.connect({
    hostname: "127.0.0.1",
    port,
    socket: {
      data(_s, chunk) {
        buffered = Buffer.concat([buffered, chunk]);
        read();
      },
      drain: () => drained(),
      close: () => {
        answered({ status: 0, body: "" });
        ended({ code: 1006, reason: "" });
      },
      error: () => {},
    },
  });
  const lines = [
    `GET ${path} HTTP/1.1`,
    `Host: ${teamName}.${BASE_DOMAIN}`,
    "Upgrade: websocket",
    "Connection: Upgrade",
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
    "Sec-WebSocket-Version: 13",
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
  ];
  socket.write(`${lines.join("\r\n")}\r\n\r\n`);

  /** All of `bytes`, waiting for the socket to drain when the kernel's buffer is full; false once it is closed. */
  async function write(bytes: Uint8Array): Promise<boolean> {
    let at = 0;
    while (at < bytes.length) {
      const wrote = socket.write(bytes.subarray(at));
      if (wrote < 0) return false;
      at += wrote;
      if (at < bytes.length) {
        const more = await Promise.race([new Promise<boolean>((resolve) => (drained = () => resolve(true))), closed.then(() => false)]);
        if (!more) return false;
      }
    }
    return true;
  }

  const { status, body } = await answer;
  return {
    status,
    body,
    texts,
    closed,
    async frame(length, piece = new Uint8Array(0), times = 1) {
      if (!(await write(header(length)))) return;
      for (let i = 0; i < times; i++) if (!(await write(piece))) return;
    },
    end: () => socket.end(),
  };
}
