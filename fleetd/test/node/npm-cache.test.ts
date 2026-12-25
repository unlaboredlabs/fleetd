// What fleetd fetches with npm for its agents' browsers keeps its cache with fleetd's files, which uninstalling deletes:
// never in the person's ~/.npm.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as agentBrowser from "../../src/node/browser/agent_browser.ts";
import * as chrome from "../../src/node/browser/chrome.ts";

const path = process.env.PATH;
const dir = mkdtempSync(join(tmpdir(), "npm-cache-"));
afterEach(() => {
  process.env.PATH = path;
  rmSync(dir, { recursive: true, force: true });
});

test("agents' browsers are fetched with an npm cache in the node's own folder", async () => {
  const said = join(dir, "said");
  for (const name of ["npm", "npx"]) {
    writeFileSync(join(dir, name), `#!/bin/sh\necho "${name} $npm_config_cache" >> "${said}"\nexit 1\n`);
    chmodSync(join(dir, name), 0o755);
  }
  process.env.PATH = `${dir}:${path}`;
  const home = join(dir, "node");
  await expect(agentBrowser.install(home)).rejects.toThrow("installing agent-browser failed");
  await expect(chrome.install(home)).rejects.toThrow("installing the browser failed");
  expect(readFileSync(said, "utf8")).toBe(`npm ${home}/browser/npm-cache\nnpx ${home}/browser/npm-cache\n`);
});
