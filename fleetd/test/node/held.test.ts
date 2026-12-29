import { ptr } from "bun:ffi";
import { expect, test } from "bun:test";
import { mkdtempSync, openSync, rmSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Hold, sayHolds } from "../../src/node/held.ts";
import { looker, waitOf } from "../../src/node/held-worker.ts";

test.if(process.platform === "linux")("a wait of the node's one thread is said with the file it was for", async () => {
  const dir = mkdtempSync(join(tmpdir(), "held-"));
  const pipe = join(dir, "a file that is slow to come");
  Bun.spawnSync(["mkfifo", pipe]);
  // A child process can itself show up in the main loop's epoll when it exits beside the open.
  const source = URL.createObjectURL(new Blob([`import { writeFileSync } from "node:fs";
    await Bun.sleep(1000);
    writeFileSync(${JSON.stringify(pipe)}, "");`], { type: "application/javascript" }));
  const writer = new Worker(source);
  const said: Hold[] = [];
  const heard = Promise.withResolvers<void>();
  const stop = sayHolds((hold) => {
    said.push(hold);
    if (hold.on.some((call) => call.includes(pipe))) heard.resolve();
  });
  try {
    // Opening it waits for the other end, as a cold file's folder waits for the disk.
    closeSync(openSync(pipe, "r"));
    await heard.promise;
    const hold = said.find((h) => h.on.some((call) => call.includes(pipe)));
    expect(hold?.ms).toBeGreaterThan(250);
    // A look right before or after may find the thread in a lock for a moment: part of the hold, but of no file.
    expect(hold?.on.filter((call) => !/^call \d+$/.test(call))).toEqual([expect.stringMatching(/^call \d+ \/.*a file that is slow to come$/)]);
  } finally {
    stop();
    writer.terminate();
    URL.revokeObjectURL(source);
    rmSync(dir, { recursive: true, force: true });
  }
});

test.if(process.platform === "linux")("a hold is three looks in a row that find it waiting, with each call it was in", () => {
  const path = Buffer.from("/a/file\0");
  const [open, lock, running] = [`257 0xffffff9c 0x${ptr(path).toString(16)} 0x0 0x0 0x0 0x0 0x1 0x2\n`, "202 0x7ffe8f329110 0x0 0x0 0x0 0x0 0x0 0x1 0x2\n", "running\n"];
  const said: Hold[] = [];
  const look = looker((hold) => said.push(hold));
  for (const [i, line] of [open, open, running, open, open, open, running, lock, open, open, lock, running, running].entries()) look(line, i * 100);
  expect(said).toEqual([{ ms: 300, on: ["call 257 /a/file"] }, { ms: 400, on: ["call 202", "call 257 /a/file"] }]);
});

test.if(process.platform === "linux")("a wait for a child started with spawnSync is said with the child's name", async () => {
  const heard = Promise.withResolvers<Hold>();
  const stop = sayHolds((hold) => {
    if (hold.on.some((call) => call.endsWith(" sleep"))) heard.resolve(hold);
  });
  try {
    Bun.spawnSync(["sleep", "1"]);
    expect((await heard.promise).ms).toBeGreaterThan(250);
  } finally {
    stop();
  }
});

test.if(process.platform === "linux")("a path is named however AT_FDCWD is passed, and a page that comes from the disk is a wait", () => {
  const path = Buffer.from("/a/file\0");
  const at = `0x${ptr(path).toString(16)}`;
  for (const here of ["0xffffff9c", "0xffffffffffffff9c"]) expect(waitOf(`257 ${here} ${at} 0x0 0x0 0x0 0x0 0x1 0x2\n`)).toBe("call 257 /a/file");
  expect(waitOf("-1 0x7ffe8f329110 0x753d4a37e3c9\n")).toBe("a page of its memory");
  expect(waitOf("running\n")).toBeUndefined();
});
