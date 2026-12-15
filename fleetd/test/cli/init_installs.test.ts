// What `fleetd init` settles by itself instead of asking or printing a command to copy: the commit author (derived,
// never typed), Node.js for agents' browsers (into fleetd's own dir, no sudo), and a Claude login the person skipped
// (never asked again).
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { installNode, nodeDirs, ownNode } from "../../src/cli/setup/node_install.ts";

const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-init-installs-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("Node.js: a download that doesn't match its checksum installs nothing", async () => {
  const fleetd = join(dir, "bad-sum");
  const fetcher = (async () => new Response("not node")) as unknown as typeof fetch;
  await expect(installNode(fleetd, fetcher, "linux", "x64")).rejects.toThrow("the download didn't match its checksum");
  expect(existsSync(nodeDirs(fleetd).dir)).toBe(false);
  expect(ownNode(fleetd)).toBeUndefined();
});
