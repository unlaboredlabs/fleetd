// What an app's compressed frames inflate to, through the hub's Inflater (fleetd/hub/link/deflate), which /app and
// /node/link both use: each message with the stream's window carried over, as the apps send them; data that isn't
// DEFLATE refused at once; and a frame that would inflate past the cap stopped as it passes it, not after.
import { expect, test } from "bun:test";
import zlib from "node:zlib";
import { Inflater } from "fleetd/hub/link/deflate";

test("a frame that inflates past the cap is stopped as it passes it, holding no more than the cap", async () => {
  const block = zlib.deflateRawSync(Buffer.alloc(1 << 20), { level: 9, finishFlush: zlib.constants.Z_SYNC_FLUSH });
  const packed = Buffer.concat(Array<Buffer>(512).fill(block));
  const bomb = packed.subarray(0, packed.length - 4);
  expect(bomb.length).toBeLessThan(1 << 20);
  Bun.gc(true);
  const before = process.memoryUsage().rss;
  const inflater = new Inflater(8 << 20);
  await expect(inflater.inflate(bomb)).rejects.toThrow("inflates past 8388608 bytes");
  // Well under what inflating it all would take.
  expect(process.memoryUsage().rss - before).toBeLessThan(128 << 20);
});
