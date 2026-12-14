// The node's binary pinned at its start, for its sessions' hosts and fleetd tools: an update renamed over the installed
// one leaves the pin alone, and the next start removes only the pins nothing runs from, the Rust session host's
// `fleetd-agent-` pins of older nodes included.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, closeSync, constants, copyFileSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pinFrom } from "../../src/node/self_exe.ts";
import { tempHome } from "../helpers.ts";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((fn) => fn()));

const isolated = { alive: () => false, runningExes: () => new Set<string>(), linkSync, openSync, copyFileSync };

function pin(exe: string, home: string, pid: number, platform: NodeJS.Platform, copy = copyFileSync): string {
  return pinFrom(exe, home, pid, platform, undefined, { ...isolated, copyFileSync: copy });
}

test("the pinned binary survives an update of the installed one, and gone nodes' pins are swept", () => {
  const dir = tempHome();
  cleanups.push(dir.done);
  const installed = join(dir.dir, "fleetd");
  writeFileSync(installed, "#!/bin/sh\necho old\n");
  chmodSync(installed, 0o755);
  // Installed through a symlink, as ~/.local/bin does.
  const link = join(dir.dir, "shim");
  symlinkSync(installed, link);
  const home = join(dir.dir, "node");
  mkdirSync(join(home, "bin"), { recursive: true });
  // A gone node's pin (no pid is that high).
  const gone = join(home, "bin", "fleetd-bun-999999999");
  writeFileSync(gone, "");
  const pinned = pin(link, home, 999999998, "linux");
  expect(pinned).toBe(join(home, "bin", "fleetd-bun-999999998"));
  expect(existsSync(gone)).toBe(false);
  expect(statSync(pinned).ino).toBe(statSync(installed).ino);
  const copied = pin(link, join(dir.dir, "mac"), 4243, "darwin");
  expect(statSync(copied).ino).not.toBe(statSync(installed).ino);
  expect(statSync(copied).mode & 0o111).not.toBe(0);

  const fresh = join(dir.dir, "fleetd.new");
  writeFileSync(fresh, "#!/bin/sh\necho new\n");
  renameSync(fresh, installed);
  expect(readFileSync(pinned, "utf8")).toBe("#!/bin/sh\necho old\n");
  expect(Bun.spawnSync([pinned]).stdout.toString()).toBe("old\n");
  // The next start removes the gone pin and keeps its own.
  const again = pin(link, home, 4242, "linux");
  expect(existsSync(again)).toBe(true);
  expect(existsSync(pinned)).toBe(false);
});

function fixture(): { installed: string; home: string; bin: string } {
  const dir = tempHome();
  cleanups.push(dir.done);
  const installed = join(dir.dir, "fleetd");
  writeFileSync(installed, "binary");
  const home = join(dir.dir, "node");
  const bin = join(home, "bin");
  mkdirSync(bin, { recursive: true });
  return { installed, home, bin };
}

test("a failed rename removes only the staged copy", () => {
  const { installed, home, bin } = fixture();
  mkdirSync(join(bin, "fleetd-bun-4242", "busy"), { recursive: true });
  expect(() => pin(installed, home, 4242, "darwin")).toThrow(expect.objectContaining({ syscall: "rename" }));
  expect(readdirSync(bin)).toEqual(["fleetd-bun-4242"]);
  expect(readdirSync(join(bin, "fleetd-bun-4242"))).toEqual(["busy"]);
});

test("a missing source reaches the copy fallback after the link fails", () => {
  const { home, bin } = fixture();
  const missing = join(home, "missing");
  expect(() => pin(missing, home, 4244, "linux")).toThrow(expect.objectContaining({ code: "ENOENT", syscall: "copyfile", path: missing }));
  expect(readdirSync(bin)).toEqual([]);
});

test("a copy that runs out of space leaves no partial binary and preserves the previous pin", () => {
  const { installed, home, bin } = fixture();
  const target = join(bin, "fleetd-bun-4242");
  writeFileSync(target, "previous");
  const full = new Error("ENOSPC");
  expect(() => pin(installed, home, 4242, "darwin", (_, dest) => {
    writeFileSync(dest, "partial");
    throw full;
  })).toThrow(full);
  expect(readdirSync(bin)).toEqual(["fleetd-bun-4242"]);
  expect(readFileSync(target, "utf8")).toBe("previous");
});

test("renaming a second hard link to the same inode leaves no staging link", () => {
  const { installed, home, bin } = fixture();
  const target = pin(installed, home, 4242, "linux");
  expect(pin(installed, home, 4242, "linux")).toBe(target);
  expect(readdirSync(bin)).toEqual(["fleetd-bun-4242"]);
  expect(statSync(target).ino).toBe(statSync(installed).ino);
  expect(statSync(installed).nlink).toBe(2);
});

test("PID reuse cannot replace a known running executable, but the same inode is already pinned", () => {
  const { installed, home, bin } = fixture();
  const alias = join(dirname(home), "alias");
  symlinkSync(home, alias);
  const target = join(alias, "bin", "fleetd-bun-4242");
  const active = { ...isolated, runningExes: () => new Set([target]) };
  linkSync(installed, target);
  expect(pinFrom(installed, alias, 4242, "linux", undefined, active)).toBe(target);
  const next = join(home, "next");
  writeFileSync(next, "new binary");
  expect(() => pinFrom(next, alias, 4242, "linux", undefined, active)).toThrow("another running executable");
  expect(readFileSync(target, "utf8")).toBe("binary");
  expect(statSync(installed).nlink).toBe(2);
  expect(readdirSync(bin)).toEqual(["fleetd-bun-4242"]);
});

test.skipIf(process.platform !== "linux")("a running pin under a symlinked home survives PID reuse and sweeping", async () => {
  const { installed, home, bin } = fixture();
  const alias = join(dirname(home), "alias");
  symlinkSync(home, alias);
  const target = join(alias, "bin", "fleetd-bun-4242");
  copyFileSync("/bin/sh", target);
  const inode = statSync(target).ino;
  const child = Bun.spawn([target, "-c", "echo ready; read line || :"], { cwd: home, env: { HOME: home }, stdin: "pipe", stdout: "pipe" });
  try {
    expect((await child.stdout.getReader().read()).done).toBe(false);
    const executable = () => readlinkSync(`/proc/${child.pid}/exe`);
    const resolved = join(realpathSync(bin), "fleetd-bun-4242");
    expect(executable()).toBe(resolved);
    const active = { ...isolated, runningExes: () => new Set([executable()]) };
    expect(pinFrom(resolved, alias, 4242, "linux", undefined, active)).toBe(target);
    expect(() => pinFrom(installed, alias, 4242, "linux", undefined, active)).toThrow("another running executable");
    pinFrom(installed, alias, 4243, "linux", undefined, active);
    expect(statSync(target).ino).toBe(inode);
    expect(executable()).toBe(resolved);
    expect(readdirSync(bin).sort()).toEqual(["fleetd-bun-4242", "fleetd-bun-4243"]);
  } finally {
    child.stdin.end();
    await child.exited;
  }
});

test("a reused PID never adopts or removes legacy temporary files or unknown names", () => {
  const { installed, home, bin } = fixture();
  const names = [".fleetd-bun-4242.tmp", ".fleetd-bun-4243.tmp", ".fleetd-agent-4242.tmp", ".fleetd-bun-4242.tmp.bak", "notes.tmp"];
  for (const name of names) writeFileSync(join(bin, name), name);
  const shared = join(bin, ".fleetd-bun-4244.tmp");
  linkSync(installed, shared);
  const target = pin(installed, home, 4242, "darwin");
  for (const name of names) expect(readFileSync(join(bin, name), "utf8")).toBe(name);
  expect(statSync(shared).ino).toBe(statSync(installed).ino);
  expect(readFileSync(target, "utf8")).toBe("binary");
});

function killDuringCopy(installed: string, home: string, platform: NodeJS.Platform) {
  const writer = `
    import { openSync, writeFileSync } from "node:fs";
    import { pinFrom } from ${JSON.stringify(import.meta.resolve("../../src/node/self_exe.ts"))};
    pinFrom(${JSON.stringify(installed)}, ${JSON.stringify(home)}, 4242, ${JSON.stringify(platform)}, undefined, {
      alive: () => false, runningExes: () => new Set(), openSync,
      linkSync() { throw new Error("EXDEV"); },
      copyFileSync(_, dest) {
        writeFileSync(dest, "partial");
        process.kill(process.pid, "SIGKILL");
      },
    });
  `;
  const stopped = Bun.spawnSync([process.execPath, "-e", writer], { cwd: home, env: { HOME: home, FLEETD_HOME: home, TMPDIR: home } });
  expect(stopped.signalCode).toBe("SIGKILL");
}

function supportsUnnamedCopy() {
  if (process.platform !== "linux") return false;
  const scratch = tempHome();
  try {
    closeSync(openSync(scratch.dir, 0o20000000 | constants.O_DIRECTORY | constants.O_RDWR, 0o700));
    return true;
  } catch {
    return false;
  } finally {
    scratch.done();
  }
}

const unnamed = supportsUnnamedCopy();
const crossDevice = { ...isolated, linkSync() { throw new Error("EXDEV"); } };

test.skipIf(!unnamed)("Linux publishes an unnamed executable directly or replaces an old pin only after copying", () => {
  const { installed, home, bin } = fixture();
  const target = join(bin, "fleetd-bun-4242");
  chmodSync(installed, 0o755);
  const first = pinFrom(installed, home, 4242, "linux", undefined, crossDevice);
  expect(first).toBe(target);
  expect(statSync(target).mode & 0o111).not.toBe(0);
  writeFileSync(installed, "new");
  const second = pinFrom(installed, home, 4242, "linux", undefined, {
    ...crossDevice,
    copyFileSync(source, dest, flags) {
      copyFileSync(source, dest, flags);
      expect(statSync(dest).nlink).toBe(0);
      expect(readFileSync(target, "utf8")).toBe("binary");
      expect(readdirSync(bin)).toEqual(["fleetd-bun-4242"]);
    },
  });
  expect(readFileSync(second, "utf8")).toBe("new");
  expect(statSync(second).nlink).toBe(1);
  expect(readdirSync(bin)).toEqual(["fleetd-bun-4242"]);
});

test.skipIf(process.platform !== "linux")("unsupported unnamed files use private staging; denied opens preserve the old pin", () => {
  const { installed, home, bin } = fixture();
  const denied = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
  const target = pinFrom(installed, home, 4242, "linux", undefined, {
    ...crossDevice,
    openSync: denied("EOPNOTSUPP"),
    copyFileSync(source, dest, flags) {
      expect(dirname(dirname(String(dest)))).toBe(bin);
      copyFileSync(source, dest, flags);
    },
  });
  writeFileSync(installed, "new");
  expect(() => pinFrom(installed, home, 4242, "linux", undefined, { ...crossDevice, openSync: denied("EACCES") })).toThrow("EACCES");
  expect(readFileSync(target, "utf8")).toBe("binary");
  expect(readdirSync(bin)).toEqual(["fleetd-bun-4242"]);
});

test.skipIf(!unnamed)("repeated Linux hard stops mid-copy leave no staged bytes or names", () => {
  const { installed, home, bin } = fixture();
  const names = [".fleetd-bun-4242.tmp", ".fleetd-pin-unknown", "fleetd-bun-4242"];
  for (const name of names) writeFileSync(join(bin, name), name);
  for (let attempt = 0; attempt < 3; attempt++) {
    killDuringCopy(installed, home, "linux");
    expect(readdirSync(bin).sort()).toEqual(names);
    for (const name of names) expect(readFileSync(join(bin, name), "utf8")).toBe(name);
  }
});

test("a hard stop during a private fallback copy leaves the published pin intact and the next writer ignores private residue", () => {
  const { installed, home, bin } = fixture();
  const target = join(bin, "fleetd-bun-4242");
  writeFileSync(target, "previous");
  killDuringCopy(installed, home, "darwin");
  expect(readFileSync(target, "utf8")).toBe("previous");
  const afterStop = readdirSync(bin).sort();
  expect(afterStop).toEqual([expect.stringMatching(/^\.fleetd-pin-/), "fleetd-bun-4242"]);
  const partial = join(bin, afterStop[0]!, "binary");
  expect(readFileSync(partial, "utf8")).toBe("partial");
  expect(pin(installed, home, 4242, "darwin")).toBe(target);
  expect(readFileSync(target, "utf8")).toBe("binary");
  expect(readFileSync(partial, "utf8")).toBe("partial");
  expect(readdirSync(bin).sort()).toEqual(afterStop);
});

test("cleanup never removes unexpected files or masks the original copy error", () => {
  const { installed, home } = fixture();
  const failure = new Error("copy interrupted");
  let stage = "";
  expect(() => pin(installed, home, 4242, "darwin", (_, dest) => {
    stage = dirname(String(dest));
    writeFileSync(dest, "partial");
    writeFileSync(join(stage, "notes"), "unknown");
    throw failure;
  })).toThrow(failure);
  expect(readdirSync(stage)).toEqual(["notes"]);
  expect(readFileSync(join(stage, "notes"), "utf8")).toBe("unknown");
});

test("overlapping copies with the same PID publish complete pins without sharing staging", () => {
  const { installed, home, bin } = fixture();
  const second = join(home, "second");
  writeFileSync(second, "second");
  const target = pin(installed, home, 4242, "darwin", (source, dest) => {
    writeFileSync(dest, "partial");
    const published = pin(second, home, 4242, "darwin");
    expect(readFileSync(published, "utf8")).toBe("second");
    expect(readFileSync(dest, "utf8")).toBe("partial");
    copyFileSync(source, dest);
  });
  expect(readFileSync(target, "utf8")).toBe("binary");
  expect(readdirSync(bin)).toEqual(["fleetd-bun-4242"]);
});
