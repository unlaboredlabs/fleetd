// The Screens page's pictures against what a machine may send: a frame too long, or whose header names too many
// pixels, is refused before anything decodes it; the rest decode with a pixel cap, one at a time on the instance; and
// showing them never rejects, whatever the database does meanwhile.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import type { BrowserFrame } from "fleetd/contracts";
import { FRAME_MAX_PIXELS, shrink } from "../../src/browser/app.ts";
import type { Instance } from "../../src/instance.ts";
import { database, instance, type TestDb, startOne, stopCluster } from "../harness.ts";

let db: TestDb;
let one: Instance;

/** Every `new Bun.Image(…)` while a test runs: its options, which a decode passes and a header's read doesn't. */
const made: (Record<string, unknown> | null)[] = [];
/** How many times a header was read (`metadata()`), which decodes nothing. */
let headers = 0;
const Real = Bun.Image;

beforeAll(async () => {
  ({ db, one } = await startOne());
  (Bun as unknown as { Image: unknown }).Image = class extends Real {
    constructor(bytes: Uint8Array, options?: Record<string, unknown>) {
      made.push(options ?? null);
      super(bytes as never, options as never);
    }
    override metadata() {
      headers += 1;
      return super.metadata();
    }
  };
});
afterEach(() => {
  made.length = 0;
  headers = 0;
});
afterAll(async () => {
  (Bun as unknown as { Image: unknown }).Image = Real;
  await stopCluster(db, one);
});

/** A PNG's signature and header only, naming `width` × `height`: nothing past it to decode. */
function pngHeader(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const type = Buffer.from("IHDR");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(Bun.hash.crc32(Buffer.concat([type, ihdr])) >>> 0);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(13);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), length, type, ihdr, crc]);
}

const frame = (jpegB64: string, seq = 1): BrowserFrame => ({ sessionId: `B${"1".repeat(32)}`, seq, jpegB64, width: 1, height: 1, control: "agent" });
const decodes = () => made.filter((o) => o !== null && "maxPixels" in o).length;

test("a frame whose header names more than FRAME_MAX_PIXELS is refused from its header, never decoded", async () => {
  const side = Math.ceil(Math.sqrt(FRAME_MAX_PIXELS)) + 1;
  expect(await shrink(one.service, frame(pngHeader(side, side).toString("base64")))).toBeUndefined();
  // Its header read, and nothing more: no image made to decode it.
  expect([headers, made.length, decodes()]).toEqual([1, 1, 0]);
});
