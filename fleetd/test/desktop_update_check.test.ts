// Parallel desktop-update-check.sh runs (edge / desktop-linux runs AppImage and deb side by side) must each get their
// own FLEETD_HOME and XDG_CACHE_HOME so two packaged apps never collide on Electron's per-userData single-instance
// lock (app/desktop/src/main/index.ts) or electron-updater's cache directory.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { tempHome } from "./helpers.ts";

setDefaultTimeout(30_000);

const home = tempHome();
afterAll(home.done);

const ROOT = resolve(import.meta.dir, "../..");
const SCRIPT = join(ROOT, ".github/release/desktop-update-check.sh");

const freePort = (): number => {
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = srv.port;
  srv.stop(true);
  if (port === undefined) throw new Error("ephemeral port unavailable");
  return port;
};

// Mirrors app/desktop/src/main/index.ts (userData from FLEETD_HOME + single-instance lock) and electron-updater cache.
const FAKE_APP = `#!/usr/bin/env bun
import { closeSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const outFile = process.argv[2];
const fleetdHome = process.env.FLEETD_HOME;
const configHome = process.env.XDG_CONFIG_HOME || join(process.env.HOME || "", ".config");
const fleetdDir = fleetdHome && isAbsolute(fleetdHome) ? fleetdHome : join(configHome, "fleetd");
const userData = join(fleetdDir, "desktop");
const cacheDir = join(process.env.XDG_CACHE_HOME || join(process.env.HOME || "", ".cache"), "fleetd-desktop-updater");

mkdirSync(userData, { recursive: true });
mkdirSync(cacheDir, { recursive: true });

try {
  closeSync(openSync(join(userData, "SingletonLock"), "wx"));
} catch {
  console.error("second instance lost single-instance lock");
  process.exit(0);
}

try {
  closeSync(openSync(join(cacheDir, "updater.lock"), "wx"));
} catch {
  console.error("Error: updater cache collision");
  process.exit(1);
}

const yml = process.platform === "darwin" ? "latest-mac.yml" : "latest-linux.yml";
const res = await fetch(\`\${process.env.FLEETD_BASE_URL}/\${yml}\`);
if (!res.ok) {
  console.error(\`Error: feed returned \${res.status}\`);
  process.exit(1);
}

writeFileSync(outFile, JSON.stringify({ fleetdHome: fleetdHome ?? null, xdgCacheHome: process.env.XDG_CACHE_HOME ?? null, userData, cacheDir }));
console.log("update ready");
setInterval(() => {}, 1000);
`;

test("parallel desktop-update-check.sh runs isolate FLEETD_HOME and XDG_CACHE_HOME", async () => {
  const sharedHome = join(home.dir, "shared-home");
  const tmpDir = join(home.dir, "tmp");
  const explicitHome = join(home.dir, "explicit-home");
  const explicitCache = join(home.dir, "explicit-cache");
  mkdirSync(sharedHome, { recursive: true });
  mkdirSync(tmpDir, { recursive: true });

  const asset = join(home.dir, "fleetd-test.bin");
  writeFileSync(asset, "release asset bytes\n");

  const fakeApp = join(home.dir, "fake-desktop");
  writeFileSync(fakeApp, FAKE_APP);
  chmodSync(fakeApp, 0o755);

  const runCheck = async (port: number, outFile: string, extraEnv: Record<string, string> = {}) => {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && k !== "FLEETD_HOME" && k !== "XDG_CACHE_HOME") env[k] = v;
    }
    env.HOME = sharedHome;
    env.XDG_CONFIG_HOME = join(sharedHome, ".config");
    env.TMPDIR = tmpDir;
    env.FEED_PORT = String(port);
    env.CHECK_WAIT = "15";
    env.DONE_MARKER = "update ready";
    Object.assign(env, extraEnv);

    const child = Bun.spawn(["bash", SCRIPT, asset, fakeApp, outFile], { cwd: ROOT, env, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code, stdout, stderr };
  };

  const outA = join(home.dir, "run-a.json");
  const outB = join(home.dir, "run-b.json");
  const outExplicit = join(home.dir, "run-explicit.json");

  const [a, b, c] = await Promise.all([
    runCheck(freePort(), outA),
    runCheck(freePort(), outB),
    runCheck(freePort(), outExplicit, { FLEETD_HOME: explicitHome, XDG_CACHE_HOME: explicitCache }),
  ]);

  expect(a.code, a.stdout + a.stderr).toBe(0);
  expect(b.code, b.stdout + b.stderr).toBe(0);
  expect(c.code, c.stdout + c.stderr).toBe(0);

  const infoA = JSON.parse(readFileSync(outA, "utf8")) as { fleetdHome: string; xdgCacheHome: string; userData: string; cacheDir: string };
  const infoB = JSON.parse(readFileSync(outB, "utf8")) as { fleetdHome: string; xdgCacheHome: string; userData: string; cacheDir: string };
  const infoC = JSON.parse(readFileSync(outExplicit, "utf8")) as { fleetdHome: string; xdgCacheHome: string; userData: string; cacheDir: string };

  expect(isAbsolute(infoA.fleetdHome)).toBe(true);
  expect(isAbsolute(infoB.fleetdHome)).toBe(true);
  expect(infoA.fleetdHome).not.toBe(infoB.fleetdHome);
  expect(infoA.userData).not.toBe(infoB.userData);
  expect(infoA.xdgCacheHome).not.toBe(infoB.xdgCacheHome);
  expect(infoA.cacheDir).not.toBe(infoB.cacheDir);

  expect(infoC.fleetdHome).toBe(explicitHome);
  expect(infoC.xdgCacheHome).toBe(explicitCache);
});
