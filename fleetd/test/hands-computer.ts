// `fleetd managed-commands` for managed_hands_computer.test.ts: the real command, in a cgroup and a folder of the test's.
import { existsSync } from "node:fs";
import { computer, main, type Parts } from "../src/managed/hands/computer.ts";

const [cgroup, dir, ...argv] = process.argv.slice(2) as [string, string, ...string[]];
const base = { ...computer([process.execPath, import.meta.path, cgroup, dir]), cgroup, dir: () => dir, root: false, tmp: false, system: `${dir}.environment` };
const { pnpmCopy: _, ...withoutPnpm } = base;
const parts: Parts = existsSync(`${dir}.no-pnpm`) ? ({ ...withoutPnpm, fsType: () => 0xef53 } as Parts) : base;
process.exitCode = await main(argv, parts);
