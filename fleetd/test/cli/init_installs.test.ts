// What `fleetd init` settles by itself instead of asking or printing a command to copy: the commit author (derived,
// never typed), Node.js for agents' browsers (into fleetd's own dir, no sudo), and a Claude login the person skipped
// (never asked again).
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { keepAnswer, readAnswers } from "../../src/cli/setup/answers.ts";
import { deriveIdentity } from "../../src/cli/setup/hub_wizard.ts";
import { installNode, nodeDirs, nodeMajorOf, nodeTarball, ownNode } from "../../src/cli/setup/node_install.ts";
import { NODE_VERSION } from "../../src/node/agents_mac/tools.ts";

const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-init-installs-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const nothing = async () => {
  throw new Error("not there");
};

test("the author: the workspace's linked GitHub account first", async () => {
  const id = await deriveIdentity(dir, true, {
    linked: async () => ({ name: "octo", email: "1+octo@users.noreply.github.com" }),
    ghUser: async () => JSON.stringify({ login: "other", id: 2 }),
  });
  expect(id).toEqual({ name: "octo", email: "1+octo@users.noreply.github.com" });
});

test("the author: else gh's account, as GitHub's noreply address", async () => {
  const id = await deriveIdentity(dir, true, { linked: async () => undefined, ghUser: async () => JSON.stringify({ login: "octo", id: 583231 }), gitConfig: nothing });
  expect(id).toEqual({ name: "octo", email: "583231+octo@users.noreply.github.com" });
});

test("the author: else git's own user, then the neutral one", async () => {
  const git = { "user.name": "Ada", "user.email": "ada@example.com" } as Record<string, string>;
  expect(await deriveIdentity(dir, false, { linked: async () => undefined, gitConfig: async (k) => git[k]! })).toEqual({ name: "Ada", email: "ada@example.com" });
  // gh there but not logged in says nothing usable: git's user still counts.
  expect(await deriveIdentity(dir, true, { linked: async () => undefined, ghUser: nothing, gitConfig: async (k) => git[k]! })).toEqual({ name: "Ada", email: "ada@example.com" });
  expect(await deriveIdentity(dir, false, { linked: nothing, gitConfig: nothing })).toEqual({ name: "fleetd", email: "noreply@fleetd.invalid" });
});

test("Node.js: nodejs.org's pinned tarballs, for the machines fleetd runs on", () => {
  for (const [platform, arch] of [["linux", "x64"], ["linux", "arm64"], ["darwin", "x64"], ["darwin", "arm64"]]) {
    const t = nodeTarball(platform!, arch!)!;
    expect(t.url).toBe(`https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-${platform}-${arch}.tar.gz`);
    expect(t.sha256).toMatch(/^[0-9a-f]{64}$/);
  }
  expect(nodeTarball("win32", "x64")).toBeUndefined();
  expect(nodeMajorOf("v18.19.1\n")).toBe(18);
  expect(nodeMajorOf("node: not found")).toBeUndefined();
});

test("Node.js: a download that doesn't match its checksum installs nothing", async () => {
  const fleetd = join(dir, "bad-sum");
  const fetcher = (async () => new Response("not node")) as unknown as typeof fetch;
  await expect(installNode(fleetd, fetcher, "linux", "x64")).rejects.toThrow("the download didn't match its checksum");
  expect(existsSync(nodeDirs(fleetd).dir)).toBe(false);
  expect(ownNode(fleetd)).toBeUndefined();
});

test("Node.js: a failed download says so in a few words", async () => {
  const fetcher = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
  await expect(installNode(join(dir, "down"), fetcher, "linux", "x64")).rejects.toThrow("couldn't download it: nodejs.org answered 503");
});

test("Node.js: fleetd's own counts only at the pinned version", () => {
  const fleetd = join(dir, "own");
  const { dir: nodeDir, bin } = nodeDirs(fleetd);
  mkdirSync(nodeDir, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "node"), "");
  writeFileSync(join(nodeDir, "VERSION"), "20.0.0");
  expect(ownNode(fleetd)).toBeUndefined();
  writeFileSync(join(nodeDir, "VERSION"), NODE_VERSION);
  expect(ownNode(fleetd)).toBe(join(bin, "node"));
});

test("a skipped Claude login is kept, and never asked again", () => {
  const home = join(dir, "hub");
  expect(readAnswers(home)).toEqual({});
  keepAnswer(home, { claudeLogin: "skipped" });
  expect(readAnswers(home)).toEqual({ claudeLogin: "skipped" });
  // A file it can't read is no answer, not a crash.
  writeFileSync(join(home, "init.json"), "{");
  expect(readAnswers(home)).toEqual({});
});
