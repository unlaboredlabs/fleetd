// The node's binary pinned at its start, for its sessions' hosts and fleetd tools: an update renamed over the installed
// one leaves the pin alone, and the next start removes only the pins nothing runs from, the Rust session host's
// `fleetd-agent-` pins of older nodes included.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pinFrom } from "../../src/node/self_exe.ts";
import { tempHome } from "../helpers.ts";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((fn) => fn()));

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
  const pinned = pinFrom(link, home, 999999998, "linux");
  expect(pinned).toBe(join(home, "bin", "fleetd-bun-999999998"));
  expect(existsSync(gone)).toBe(false);
  expect(statSync(pinned).ino).toBe(statSync(installed).ino);
  const copied = pinFrom(link, join(dir.dir, "mac"), 4243, "darwin");
  expect(statSync(copied).ino).not.toBe(statSync(installed).ino);
  expect(statSync(copied).mode & 0o111).not.toBe(0);

  const fresh = join(dir.dir, "fleetd.new");
  writeFileSync(fresh, "#!/bin/sh\necho new\n");
  renameSync(fresh, installed);
  expect(readFileSync(pinned, "utf8")).toBe("#!/bin/sh\necho old\n");
  expect(Bun.spawnSync([pinned]).stdout.toString()).toBe("old\n");
  // The next start removes the gone pin and keeps its own.
  const again = pinFrom(link, home, process.pid, "linux");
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

test("a pin that fails part way leaves no temporary copy behind", () => {
  const { installed, home, bin } = fixture();
  // The rename fails: something not a file holds the pin's name.
  mkdirSync(join(bin, "fleetd-bun-4242", "busy"), { recursive: true });
  expect(() => pinFrom(installed, home, 4242, "darwin")).toThrow();
  expect(readdirSync(bin).sort()).toEqual(["fleetd-bun-4242"]);
  // The copy itself fails: nothing to copy.
  expect(() => pinFrom(join(home, "missing"), home, 4244, "linux")).toThrow();
  expect(existsSync(join(bin, ".fleetd-bun-4244.tmp"))).toBe(false);
});

test("the next start removes a gone node's temporary copy, and only that", () => {
  const { installed, home, bin } = fixture();
  // A node stopped mid-copy left its temporary copy; no pid is that high.
  const dead = join(bin, ".fleetd-bun-999999999.tmp");
  writeFileSync(dead, "partial");
  // One a starting node is writing right now: this process runs.
  const live = join(bin, `.fleetd-bun-${process.pid}.tmp`);
  writeFileSync(live, "in progress");
  // Not the node's own names: kept whatever they hold.
  const other = [".fleetd-bun-999999997.tmp.bak", ".fleetd-bun-x.tmp", ".fleetd-bun-.tmp", "notes.tmp"].map((n) => join(bin, n));
  for (const p of other) writeFileSync(p, "user");
  // A gone node's copy that shares its data with another name: removing it frees nothing, and the data is shared.
  const shared = join(bin, ".fleetd-bun-999999996.tmp");
  linkSync(installed, shared);
  // A gone node's name that isn't a file.
  const notFile = join(bin, ".fleetd-bun-999999995.tmp");
  mkdirSync(notFile);

  pinFrom(installed, home, 4243, "darwin");
  expect(existsSync(dead)).toBe(false);
  expect(readFileSync(live, "utf8")).toBe("in progress");
  for (const p of other) expect(readFileSync(p, "utf8")).toBe("user");
  expect(existsSync(shared)).toBe(true);
  expect(existsSync(notFile)).toBe(true);
  expect(existsSync(join(bin, ".fleetd-bun-4243.tmp"))).toBe(false);
  expect(readFileSync(join(bin, "fleetd-bun-4243"), "utf8")).toBe("binary");
});
