import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { signerEnv } from "./release_signing.ts";
import { setup, GH, KEY, ROOT, consistent, home, publish } from "./publish_hang_kit.ts";

setup();

test.concurrent("a publish that can't read what the build before holds puts nothing up: it is no first build", async () => {
  const blind = await publish("blind", ["before 99 release download edge -p SHA256SUMS"]);
  expect([blind.status, blind.log]).toEqual([1, expect.stringContaining("nothing was published")]);
  expect(blind.calls.filter((c) => /release (create|upload|edit)/.test(c))).toEqual([]);
  expect(existsSync(join(blind.dir, "releases/build-0.9.12"))).toBe(false);
});

test.concurrent("default cut-offs cut hung uploads at <= 30 s (<= 20 s for small files and reads) so 3 hangs fit in one publish", async () => {
  const dir = join(home.dir, "default-limits");
  const releases = join(dir, "releases");
  for (const d of ["bin", "dist", "home", "releases/edge"]) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, "bin/gh"), GH, { mode: 0o755 });
  // Stand-in `timeout` that records the real default cut-off each net.sh call chooses (no NET_TRY override).
  const TIMEOUT = `#!/usr/bin/env bash
if [ "$1" = -k ]; then shift 2; fi
limit="$1"; shift
echo "try $limit $*" >> "$ROOT_DIR/timeouts"
"$@"
rc=$?
if [ "$rc" -eq 124 ]; then echo "cut $limit $*" >> "$ROOT_DIR/timeouts"; fi
exit "$rc"
`;
  writeFileSync(join(dir, "bin/timeout"), TIMEOUT, { mode: 0o755 });
  const env = {
    PATH: `${dir}/bin:${process.env.PATH ?? "/usr/bin:/bin"}`,
    HOME: join(dir, "home"),
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    ROOT_DIR: dir,
    ...signerEnv(dir, KEY.key, [KEY.cert]),
    GITHUB_REPOSITORY: "unlaboredlabs/fleetd",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "a",
    GIT_AUTHOR_EMAIL: "a@example.invalid",
    GIT_COMMITTER_NAME: "a",
    GIT_COMMITTER_EMAIL: "a@example.invalid",
    CHANNEL: "edge",
    CLI_PUBLISH: "true",
    GH_TOKEN: "x",
    ROLLOUT_SETTLE_MS: "0",
    ROLLOUT_GH_RETRY_MS: "0",
  };
  const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: dir, env }).stdout.toString().trim();
  git("init", "-q", "-b", "main");
  git("init", "-q", "--bare", `${dir}/origin.git`);
  git("remote", "add", "origin", `${dir}/origin.git`);
  const big = (label: string) => Buffer.alloc(1_050_000, label.charCodeAt(0));
  const runOne = async (build: string, simHang: boolean) => {
    // Each build's commit changes the app it ships.
    mkdirSync(join(dir, "app/desktop"), { recursive: true });
    writeFileSync(join(dir, "app/desktop/page"), build);
    git("add", "app/desktop/page");
    git("commit", "-q", "-m", `Build ${build}`);
    Bun.spawnSync(["rm", "-rf", join(dir, "dist")]);
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist/fleetd-bun-linux-x64"), big(build.slice(-1)));
    writeFileSync(join(dir, "dist/fleetd-desktop-linux-x86_64.AppImage"), big(build.slice(-1)));
    const run = Bun.spawn(["bash", join(ROOT, ".github/release/publish.sh")], {
      cwd: dir,
      env: { ...env, ...(simHang ? { SIM_HANG: "1" } : {}), VERSION: `${build}+20261225.abcdef0`, BUILD: build, APP_BUILT: "true", RELEASE_SHA: git("rev-parse", "HEAD") },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
      killSignal: "SIGKILL",
    });
    const [out, err] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()]);
    return { exitCode: await run.exited, log: out + err };
  };
  writeFileSync(join(dir, "hangs"), "");
  writeFileSync(join(dir, "timeouts"), "");
  const first = await runOne("0.9.11", false);
  if (first.exitCode !== 0) throw new Error(`0.9.11 failed: ${first.log}`);
  writeFileSync(join(dir, "log"), "");
  writeFileSync(join(dir, "timeouts"), "");
  // Three distinct large uploads and one small-file upload hang once each under production defaults.
  writeFileSync(
    join(dir, "hangs"),
    [
      "half 1 release upload build-0.9.12 */fleetd-bun-linux-x64-*",
      "half 1 release upload edge */next-*-fleetd-linux-x64 ",
      "half 1 release upload edge */next-*-fleetd-desktop-linux-x86_64.AppImage ",
      "half 1 release upload edge */next-*-release.json ",
    ].join("\n") + "\n",
  );
  const ran = await runOne("0.9.12", true);
  expect(ran.exitCode).toBe(0);
  const lines = readFileSync(join(dir, "timeouts"), "utf8").trim().split("\n");
  const cuts = lines.filter((l) => l.startsWith("cut "));
  expect(cuts).toHaveLength(4);
  const largeCuts = cuts.filter((l) => /fleetd-(bun-)?linux-x64|AppImage/.test(l)).map((l) => Number(l.split(" ")[1]));
  const smallCuts = cuts.filter((l) => /release\.json/.test(l)).map((l) => Number(l.split(" ")[1]));
  const viewLimits = lines.filter((l) => /^try \d+ gh release view edge --json assets$/.test(l)).map((l) => Number(l.split(" ")[1]));
  expect(largeCuts).toHaveLength(3);
  expect(smallCuts).toHaveLength(1);
  expect(viewLimits.length).toBeGreaterThan(0);
  for (const s of largeCuts) expect(s).toBeLessThanOrEqual(30);
  for (const s of [...smallCuts, ...viewLimits]) expect(s).toBeLessThanOrEqual(20);
  // Three hung large uploads plus a clean publish (~162 s) stay well under NET_BUDGET (360 s); at 90 s each it was 432 s.
  const threeHangSeconds = largeCuts.reduce((a, b) => a + b, 0);
  expect(threeHangSeconds).toBeLessThanOrEqual(90);
  expect(162 + threeHangSeconds).toBeLessThan(360);
  const held = Object.fromEntries(readdirSync(releases).map((tag) => [tag, Object.fromEntries(readdirSync(join(releases, tag)).map((f) => [f, readFileSync(join(releases, tag, f), "latin1")]))]));
  expect(consistent({ status: ran.exitCode, log: ran.log, releases: held, calls: [], dir }).builds).toEqual(["0.9.12", "0.9.11"]);
  const { GH_TRY_MS } = await import("../../.github/release/rollout.ts");
  expect(GH_TRY_MS).toBeLessThanOrEqual(45_000);
});
