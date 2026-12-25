// The node updating itself to its hub's build: fetched ahead and checked, installed with the running binary kept for a
// rollback, and the restart planned for the watcher; refused where it can't restart itself or runs a local build.
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run, type Place } from "../../src/node/update/index.ts";
import { type Feed } from "../../src/update/index.ts";
import { tempHome } from "../helpers.ts";
import { signing } from "../release_signing.ts";

const sha = (b: Uint8Array | string) => new Bun.CryptoHasher("sha256").update(b).digest("hex");

const place = (home: string, over: Partial<Place> = {}): Place => {
  mkdirSync(join(home, "bin"), { recursive: true });
  const exe = join(home, "bin", "fleetd");
  writeFileSync(exe, "old build");
  return { home: join(home, "node"), exe, services: [{ name: "fleetd-node", unit: "node" }], running: "1.0.0", releaseBuild: true, flavour: "bun", asset: "fleetd-linux-x64", ...over };
};

test("a node whose release edge republishes mid-update installs the build its release.json pinned", async () => {
  const home = tempHome();
  try {
    const p = place(home.dir);
    // Its release.json names 1.1.0 and pins its build; the plain name and SHA256SUMS are already the next build's.
    const pin = `fleetd-linux-x64-${sha("new build").slice(0, 16)}`;
    const files: Record<string, string> = {
      "release.json": JSON.stringify({ cliVersion: "1.1.0", sha256: { "fleetd-linux-x64": sha("new build") } }),
      SHA256SUMS: `${sha("the next build")}  fleetd-linux-x64\n`,
      "fleetd-linux-x64": "the next build",
      [pin]: "new build",
    };
    const feed: Feed = signing({ get: async (name) => new TextEncoder().encode(files[name] ?? "") });
    const answer = await run({ version: "1.1.0", channel: "edge" }, p.home, { place: p, feed, previous: () => new TextEncoder().encode("old build"), startWatcher: () => {} });
    expect(answer.message).toBe("restarting on 1.1.0");
    expect(readFileSync(p.exe, "utf8")).toBe("new build");
  } finally {
    home.done();
  }
});
