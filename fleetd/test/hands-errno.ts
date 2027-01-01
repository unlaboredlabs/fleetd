// Run in a child so the FFI intercept stays local. Let the real call finish, then clobber the
// thread's errno with a second failing call before handing its return value back to the caller.
import * as ffi from "bun:ffi";
import { mock } from "bun:test";
import assert from "node:assert/strict";
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const { dlopen, cc } = ffi;
const { close, access } = dlopen("libc.so.6", {
  close: { args: ["i32"], returns: "i32" },
  access: { args: ["ptr", "i32"], returns: "i32" },
}).symbols;
let overwrite = () => close(-1); // EBADF
let calls = 0;
function intercept({ symbols }: ffi.Library<ffi.Symbols>) {
  for (const [name, call] of Object.entries(symbols)) {
    if (name === "__errno_location") continue;
    Object.assign(symbols, {
      [name]: (...args: Parameters<typeof call>) => {
        const result = call(...args);
        calls++;
        overwrite();
        return result;
      },
    });
  }
  return { symbols };
}
mock.module("bun:ffi", () => ({
  ...ffi,
  dlopen: (...args: Parameters<typeof dlopen>) => intercept(dlopen(...args)),
  cc: (...args: Parameters<typeof cc>) => intercept(cc(...args)),
}));

const { rename, NOREPLACE, EXCHANGE, folderBeneath, watch, inotify, IN, probeDeadDir } = await import("../src/managed/hands/libc.ts");
const dir = process.argv[2]!;
const a = join(dir, "a");
const b = join(dir, "b");
const missing = join(dir, "missing");
writeFileSync(a, "a");
writeFileSync(b, "b");
const fd = openSync(dir, "r");
const notices = inotify();

function result(work: () => unknown) {
  try {
    return work();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!code) throw error;
    return code;
  }
}

calls = 0;
const rounds = 2_048;
let wrong = 0;
for (let i = 0; i < rounds; i++) {
  if (result(() => rename(a, b, NOREPLACE)) !== "EEXIST") wrong++;
  if (result(() => rename(a, missing, EXCHANGE)) !== "ENOENT") wrong++;
  if (result(() => folderBeneath(fd, "missing")) !== undefined) wrong++;
  if (result(() => watch(notices, missing, IN.CREATE)) !== "gone") wrong++;
  readFileSync(a);
  if (i % 128 === 0) Bun.gc(true);
}
assert.equal(wrong, 0, `wrong results in ${rounds * 4} failing calls`);
assert.equal(calls, rounds * 4);
assert.equal(readFileSync(a, "utf8"), "a");
assert.equal(readFileSync(b, "utf8"), "b");
assert.equal(existsSync(missing), false);

calls = 0;
rename(a, b, EXCHANGE);
rename(a, missing, NOREPLACE);
assert.equal(calls, 2);
assert.equal(readFileSync(b, "utf8"), "a");
assert.equal(readFileSync(missing, "utf8"), "b");
assert.equal(existsSync(a), false);
// A spurious ENOENT would silently hide the bad descriptor or mark a live directory dead.
overwrite = () => access(Buffer.from("\0"), 0);
assert.equal(result(() => folderBeneath(-1, ".")), "EBADF");
assert.equal(probeDeadDir(fd), "alive");
assert.equal(result(() => rename(b, missing, NOREPLACE)), "EEXIST");
closeSync(fd);
closeSync(notices);
