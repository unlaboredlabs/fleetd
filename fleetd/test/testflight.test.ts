// The phone release's checks that a release reached phones: which TestFlight builds App Store Connect offers testers
// (.github/release/testflight.ts), and that fleetd.sh serves a published over-the-air update to the runtime version it
// was made for (.github/release/mobile-update.sh served).
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseBuilds, ready, table, unusable, type Build } from "../../.github/release/testflight.ts";

const ROOT = join(import.meta.dir, "../..");

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

/** App Store Connect's answer for builds (number, processing state, internal testing state). */
const answer = (builds: [string, string, string, boolean?][]) => ({
  data: builds.map(([number, processing, , expired], i) => ({
    id: `b${i}`,
    type: "builds",
    attributes: { version: number, uploadedDate: "2026-11-28T18:10:00-08:00", processingState: processing, expired: expired ?? false },
    relationships: { buildBetaDetail: { data: { id: `d${i}`, type: "buildBetaDetails" } }, preReleaseVersion: { data: { id: "p", type: "preReleaseVersions" } } },
  })),
  included: [
    ...builds.map(([, , internal], i) => ({ id: `d${i}`, type: "buildBetaDetails", attributes: { internalBuildState: internal } })),
    { id: "p", type: "preReleaseVersions", attributes: { version: "0.9.198" } },
  ],
});

test("a build turned down, expired or missing compliance is no phone's; one still processing soon is", () => {
  const list = parseBuilds(
    answer([
      ["199", "PROCESSING", "PROCESSING"],
      ["198", "INVALID", "PROCESSING_EXCEPTION"],
      ["197", "VALID", "MISSING_EXPORT_COMPLIANCE"],
      ["196", "VALID", "IN_BETA_TESTING", true],
      ["195", "VALID", "IN_BETA_TESTING"],
    ]),
  );
  expect(list.map((b) => b.number)).toEqual(["199", "198", "197", "196", "195"]);
  expect(list[1]).toEqual({ number: "198", version: "0.9.198", uploadedAt: "2026-11-28T18:10:00-08:00", processing: "INVALID", expired: false, internal: "PROCESSING_EXCEPTION" });
  expect(list.map(unusable)).toEqual([undefined, "processing invalid", "missing export compliance", "expired", undefined]);
  expect(list.map(ready)).toEqual([false, false, false, false, true]);
  // The summary's times are UTC.
  expect(table(list.slice(1, 2))).toContain("| 198 | 0.9.198 | 2026-11-29 02:10 | invalid | processing exception | processing invalid |");
});

test("a build ready for testers in the internal group is ready, not before", () => {
  const b: Build = { number: "1", version: "0.9.1", uploadedAt: "", processing: "VALID", expired: false, internal: "READY_FOR_BETA_TESTING" };
  expect(ready(b)).toBe(true);
  expect(ready({ ...b, processing: "PROCESSING" })).toBe(false);
  expect(ready({ ...b, internal: "IN_EXPORT_COMPLIANCE_REVIEW" })).toBe(false);
});

/** mobile-update.sh served against a fake fleetd.sh serving `served` (runtime → update id). */
async function served(published: string, servedIds: Record<string, string>): Promise<{ status: number | null; out: string }> {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "served-"));
  dirs.push(dir);
  writeFileSync(join(dir, "updates.txt"), `${published}\ncert abc\n`);
  spawnSync("tar", ["-czf", join(dir, "u.tar.gz"), "-C", dir, "./updates.txt"]);
  const server = Bun.serve({
    port: 0,
    fetch: (req) => {
      const id = servedIds[`${req.headers.get("expo-platform")} ${req.headers.get("expo-runtime-version")}`];
      const stage10 = /^(0[0-9a-f]|1[0-9a])/i.test(req.headers.get("eas-client-id") ?? "");
      if (id === undefined || !stage10 || req.headers.get("expo-channel-name") !== "edge") return new Response("", { status: 404 });
      return new Response(`--fleetd-update\r\nContent-Type: application/json\r\n\r\n{"id":"${id}","runtimeVersion":"x"}\r\n--fleetd-update--\r\n`);
    },
  });
  try {
    // Not spawnSync: the fake fleetd.sh answers on this process's event loop.
    const proc = Bun.spawn(["bash", join(ROOT, ".github/release/mobile-update.sh"), "served", join(dir, "u.tar.gz"), "edge"], {
      env: { ...process.env, FLEETD_UPDATES_URL: `http://127.0.0.1:${server.port}/updates`, SERVED_WAIT_S: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, status] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { status, out: out + err };
  } finally {
    server.stop(true);
  }
}

test("a published update passes once fleetd.sh serves it to its runtime version, and fails loudly when it doesn't", async () => {
  const published = "ios r1 u1\nandroid r2 u2";
  expect((await served(published, { "ios r1": "u1", "android r2": "u2" })).status).toBe(0);
  const stale = await served(published, { "ios r1": "u0", "android r2": "u2" });
  expect(stale.status).toBe(1);
  expect(stale.out).toContain("still serves u0 to ios runtime r1, not the update u1 just published");
  expect((await served(published, { "android r2": "u2" })).out).toContain("still serves no update to ios runtime r1");
});

test("App Store Connect unreadable: stdout, which goes to $GITHUB_OUTPUT, holds builds=unknown alone; the warning goes to stderr", () => {
  const env: Record<string, string | undefined> = { ...process.env, ASC_KEY_ID: "", ASC_ISSUER_ID: "", ASC_KEY_P8_BASE64: "" };
  const out = spawnSync("bun", [join(ROOT, ".github/release/testflight.ts"), "status"], { encoding: "utf8", env: env as NodeJS.ProcessEnv });
  expect(out.status).toBe(0);
  // Every stdout line is an output the runner accepts: name=value.
  expect(out.stdout.trim().split("\n")).toEqual(["builds=unknown"]);
  expect(out.stderr).toContain("::warning::TestFlight's builds couldn't be read");
});
