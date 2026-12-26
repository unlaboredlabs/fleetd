// The records on the stream between a box's screen bridge (../browser/box_rtc.ts, ../device/box_rtc.ts,
// ../device/android_part.mjs) and its holder: 4 bytes of length, big endian, counting what follows; one byte of type;
// the body. A bridge in a box may be of another version than its holder, so the bytes never change
// (test/node/browser_box_rtc.test.ts speaks them by hand).

export function pack(type: number, body: Buffer | Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(5 + body.length);
  out.writeUInt32BE(1 + body.length, 0);
  out[4] = type;
  Buffer.from(body.buffer, body.byteOffset, body.byteLength).copy(out, 5);
  return out;
}

/** Takes a stream's chunks as they come and gives each whole record; one with no type is passed over. */
export function recordReader(onRecord: (type: number, body: Buffer) => void): (chunk: Buffer) => void {
  let buf: Buffer = Buffer.alloc(0);
  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 4) {
      const len = buf.readUInt32BE(0);
      if (buf.length < 4 + len) break;
      const record = buf.subarray(4, 4 + len);
      buf = buf.subarray(4 + len);
      if (record.length < 1) continue;
      onRecord(record[0]!, record.subarray(1));
    }
  };
}
