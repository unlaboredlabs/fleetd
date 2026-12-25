// The machine `fleetd project add <folder>` names: the one this computer is to its workspace, never its host name,
// which the workspace may not know ("No machine box-node-…").
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { localMachine } from "../../src/cli/project.ts";

const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-local-machine-"));
const before = process.env.FLEETD_HOME;
beforeAll(() => {
  process.env.FLEETD_HOME = dir;
});
afterAll(() => {
  if (before === undefined) delete process.env.FLEETD_HOME;
  else process.env.FLEETD_HOME = before;
  rmSync(dir, { recursive: true, force: true });
});

test("a folder's machine is the one set up here, else the one that joined; with neither the workspace picks", () => {
  const hub = join(dir, "hub");
  mkdirSync(hub, { recursive: true });
  mkdirSync(join(dir, "node"), { recursive: true });
  expect(localMachine(hub)).toBeUndefined();

  writeFileSync(join(dir, "node/node.json"), JSON.stringify({ hub: "http://127.0.0.1:4790", machineId: "devbox", enrolled: true }));
  expect(localMachine(hub)).toBe("devbox");

  const base = { listen: "127.0.0.1:4790", url: "http://127.0.0.1:4790" };
  writeFileSync(join(hub, "setup.json"), JSON.stringify({ ...base, machines: { far: { local: false }, here: { local: true } } }));
  expect(localMachine(hub)).toBe("here");
});
