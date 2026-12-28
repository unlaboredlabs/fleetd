// A machine's compressed frame that inflates past what the link takes (a plain frame's cap): the link
// closes, and the instance never holds what it would inflate to: the node link's Inflater stops as it counts, instead
// of refusing the frame once it is whole.
import { afterAll, beforeAll, expect, test } from "bun:test";
import zlib from "node:zlib";
import { FakeNode } from "fleetd/fakes/node";
import type { Instance } from "../../src/instance.ts";
import { instance, type TestDb, startOne, stopCluster } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam } from "./fixtures.ts";

let db: TestDb;
let one: Instance;
let alpha: TestTeam;

beforeAll(async () => {
  // The clock test/link/fixtures.ts shares: where the file before this one left it is not this file's.
  clock.at = NOW;
  ({ db, one } = await startOne({ clock }));
  alpha = await fresh(db, "alpha", [one.httpPort], one);
});
afterAll(async () => {
  await alpha.stop();
  await stopCluster(db, one);
});

/** `mib` MiB of zeros as one link_deflate message: raw deflate to a sync flush, its 00 00 ff ff tail dropped. */
async function zeros(mib: number): Promise<Buffer> {
  const z = zlib.createDeflateRaw({ level: 9 });
  const out: Buffer[] = [];
  z.on("data", (chunk: Buffer) => out.push(chunk));
  const piece = Buffer.alloc(1 << 20);
  for (let i = 0; i < mib; i++) if (!z.write(piece)) await new Promise((resolve) => z.once("drain", resolve));
  await new Promise<void>((resolve) => z.flush(zlib.constants.Z_SYNC_FLUSH, () => resolve()));
  z.close();
  const all = Buffer.concat(out);
  return all.subarray(0, all.length - 4);
}

/** The most resident memory seen while `work` runs, sampled every millisecond, over what it was before. */
async function peakGrowth(work: () => Promise<unknown>): Promise<number> {
  Bun.gc(true);
  const before = process.memoryUsage().rss;
  let peak = before;
  const sample = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 1);
  try {
    await work();
  } finally {
    clearInterval(sample);
  }
  return Math.max(peak, process.memoryUsage().rss) - before;
}

test("a frame that inflates past the cap closes the link, within the memory it may take", async () => {
  const bomb = await zeros(512);
  expect(bomb.length).toBeLessThan(1 << 20);
  const node = new FakeNode(alpha.at(0).link, { machineId: "m1", enrollToken: await alpha.code("m1"), capabilities: ["link_deflate"] });
  await node.tag("welcome");
  let closed: { code: number; reason: string } | undefined;
  const grown = await peakGrowth(async () => {
    node.ws.send(bomb);
    closed = await node.closed;
  });
  console.info(`${bomb.length} bytes deflated (512 MiB of zeros): RSS grew ${Math.round(grown / (1 << 20))} MiB`);
  expect(closed).toEqual({ code: 4000, reason: expect.stringContaining("inflates past") });
  expect(grown).toBeLessThan(96 << 20);
});
