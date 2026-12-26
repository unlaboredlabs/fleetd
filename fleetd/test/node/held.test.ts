import { expect, test } from "bun:test";
import { mkdtempSync, openSync, rmSync, writeFileSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Hold, sayHolds } from "../../src/node/held.ts";

test.if(process.platform === "linux")("a wait of the node's one thread is said with the file it was for", async () => {
  const dir = mkdtempSync(join(tmpdir(), "held-"));
  const pipe = join(dir, "a file that is slow to come");
  Bun.spawnSync(["mkfifo", pipe]);
  const said: Hold[] = [];
  const heard = Promise.withResolvers<void>();
  const stop = sayHolds((hold) => {
    said.push(hold);
    if (hold.on.some((call) => call.includes(pipe))) heard.resolve();
  });
  try {
    writeFileSync(join(dir, "go.sh"), `sleep 1; : > "$1"`);
    // Opening it waits for the other end, as a cold file's folder waits for the disk.
    Bun.spawn(["sh", join(dir, "go.sh"), pipe]);
    closeSync(openSync(pipe, "r"));
    await heard.promise;
    const hold = said.find((h) => h.on.some((call) => call.includes(pipe)));
    expect(hold?.ms).toBeGreaterThan(250);
    expect(hold?.on).toEqual([expect.stringMatching(/^call \d+ \/.*a file that is slow to come$/)]);
  } finally {
    stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
