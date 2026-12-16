// The base of a hosted box's template (sandbox/image/Dockerfile, sandbox/providers/recipe.ts): it stays buildable by
// hosted providers with no context, and its pins are fleetd's own.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hosted, hostedCheck, hostedDockerfile, templateCheck } from "../../src/sandbox/providers/recipe.ts";
import { TESTED } from "../../src/node/runner/claude.ts";

const DOCKERFILE = readFileSync(join(import.meta.dir, "../../src/sandbox/image/Dockerfile"), "utf8");

test("only the Podman recipe installs and checks the pinned runtime and its userns profile", () => {
  expect(hostedDockerfile()).toBe(hosted(DOCKERFILE, { claude: TESTED }));
  expect(hostedCheck()).toBe(templateCheck(TESTED));
  const runtime = hostedDockerfile(undefined, "podman");
  for (const name of ["podman", "crun", "uidmap", "catatonit", "apparmor"]) {
    expect(hostedDockerfile()).not.toContain(` ${name}=`);
    expect(runtime).toContain(` ${name}=`);
    expect(hostedCheck("podman")).toContain(` ${name})`);
  }
  expect(hostedCheck("podman")).toContain("/etc/apparmor.d/podman");
});

// What goes into an image is fleetd's to say (W756): a source that changes under a build broke the hosted template on
// 2026-11-20 (a PPA boat.dev's base image carries). So every download is checked against a SHA-256 written here, and
// every package comes from Ubuntu's own archive on one day.
test("every download into an image is checked against its pinned SHA-256, and apt reads Ubuntu's archive on one day", () => {
  const hostedText = hosted(DOCKERFILE, { claude: TESTED });
  for (const text of [DOCKERFILE, hostedText]) {
    const flat = text.replace(/\\\n/gu, " ");
    // The hosted recipe quotes each path (sandbox/providers/recipe.ts `word`); its checksum line names it bare.
    const fetched = [...flat.matchAll(/curl [^&]*?-o (\S+)/gu)].map((m) => m[1]!.replace(/^'(.*)'$/u, "$1"));
    expect(fetched.length).toBeGreaterThan(0);
    for (const file of fetched) expect(flat).toMatch(new RegExp(`[0-9a-f]{64}  ${file.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\b`, "u"));
    // Nothing installed by a registry's or an installer's own latest word.
    for (const word of ["npx --", "npm install", "install.sh", "pip install", "add-apt-repository"]) expect(text).not.toContain(word);
  }
  // The indexes come from the snapshot's date alone; a .deb from Ubuntu's archive first (checked against the index's
  // hash), else from the snapshot.
  const mirrors = /printf '([^']*)' > \/etc\/apt\/fleetd-mirrors/u.exec(DOCKERFILE)?.[1]?.split("\\n").filter(Boolean);
  const snapshot = /^https:\/\/snapshot\.ubuntu\.com\/ubuntu\/\d{8}T\d{6}Z\/$/u;
  expect(mirrors?.map((l) => l.split("\\t"))).toEqual([
    [expect.stringMatching(snapshot), "priority:1 type:index"],
    ["http://archive.ubuntu.com/ubuntu/", "priority:1 type:deb"],
    [expect.stringMatching(snapshot), "priority:2 type:deb"],
  ]);
  expect(new Set(mirrors!.filter((l) => l.startsWith("https://")).map((l) => l.split("\\t")[0])).size).toBe(1);
  expect(DOCKERFILE).toContain("URIs: mirror+file:/etc/apt/fleetd-mirrors\\n");
  // The sources the base image came with go before the first apt-get update reads the archive.
  const first = DOCKERFILE.indexOf("&& apt-get update && tries apt-get install");
  expect(first).toBeGreaterThan(0);
  expect(DOCKERFILE.indexOf("rm -f /etc/apt/sources.list.d/")).toBeLessThan(first);
  expect(DOCKERFILE.indexOf("snapshot.ubuntu.com")).toBeLessThan(first);
});
