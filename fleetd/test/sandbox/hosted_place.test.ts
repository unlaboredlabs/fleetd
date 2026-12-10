// The hosted place (src/node/place/hosted.ts) end to end against fleetd's computers' stand-in server, its box running here as the
// provider would run it: setup's command boots the box and runs in it, the session host starts there with a stand-in
// claude and its lines come over the box's link, a node that lets go re-adopts it, a session on the machine's own
// login is refused, the session's ports reach the machine though setup made the box, Claude's endpoint is the box's
// to reach (the team's tailnet, never a relay), and stop brings the work back and deletes the box. A box on this machine shares its paths, so
// the worktree's sync is a no-op here (hosted_files.test.ts tests it apart).
import { afterAll, afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { boatStandIn, KEY, localRunner, type StandIn } from "./stand_ins.ts";
import { provider } from "../../src/sandbox/providers/index.ts";
import { Boxes, setBoxes } from "../../src/node/sandbox/remote/boxes.ts";
import { BOX_DIR } from "../../src/node/sandbox/remote/bootstrap.ts";
import { BOX_CLAUDE, BoxNotReady, hasBox, HostedDown, hostedBox, hostedPlace, hostedProbe, mirroredIn, mirrorNow, readRecord } from "../../src/node/place/hosted.ts";
import { disksDir } from "../../src/node/place/image.ts";
import { deliverOrderVar, orderEnvFile, orderScriptPath, sessionVarsPath, writeSessionEnv } from "../../src/node/secrets/env.ts";
import { keepMirrored, type BoxFs } from "../../src/node/sandbox/remote/files.ts";
import { LeadRelay } from "../../src/node/lead/index.ts";
import { Masker } from "../../src/node/mask.ts";
import { notStartedLine } from "../../src/hub/leads/cut_off.ts";

const MAIN = join(import.meta.dir, "../../src/main.ts");
const tmp = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-hosted-place-"));
let server: StandIn | undefined;
let cleanup = async () => {};
afterEach(async () => {
  server?.stop();
  await cleanup();
});
afterAll(async () => {
  setBoxes(undefined);
  rmSync(tmp, { recursive: true, force: true });
});

const FLEETD = new TextEncoder().encode(`#!/bin/sh\nexec ${process.execPath} ${MAIN} "$@"\n`);
const sha = (b: Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex");

/** Says it started, then runs until its stdin closes. */
const CLAUDE = `#!/bin/sh
echo '{"type":"system","subtype":"init","claude_code_version":"2.1.302","model":"m1","cwd":"/fake"}'
exec cat > /dev/null
`;

function sh(cwd: string, cmd: string): string {
  const r = Bun.spawnSync(["sh", "-c", cmd], { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } });
  if (r.exitCode !== 0) throw new Error(`${cmd}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

async function setup() {
  // Each test its own node, home and repo.
  const base = mkdtempSync(join(tmp, "t-"));
  const home = join(base, "node");
  const HOME = join(base, "home");
  mkdirSync(home, { recursive: true });
  mkdirSync(HOME, { recursive: true });
  const claude = join(base, "claude");
  writeFileSync(claude, CLAUDE);
  chmodSync(claude, 0o755);
  BOX_CLAUDE.path = claude;
  // A stand-in box has no curl of a box's: its check of Claude is the test's.
  hostedProbe.probe = async () => {};
  const repo = join(base, "repo");
  sh(base, `git init -q -b main ${repo} && cd ${repo} && echo a > a.txt && git add -A && git commit -qm one && git config extensions.worktreeConfig true`);
  const cwd = join(home, "worktrees", "T1");
  sh(repo, `git worktree add -q -b fleetd/T1 ${cwd}`);
  const local = localRunner(join(base, "boxes"), BOX_DIR);
  cleanup = local.cleanup;
  const s = boatStandIn(local.runner);
  server = s;
  local.track(s);
  const boxes = new Boxes(home, "devbox", { open: (b) => b }, {
    provider: (p, auth) => provider(p, auth, { urls: { api: `${s.url}/api/v1`, sandbox: (box, port) => `${s.url}/box/${box}/${port}` }, pollMs: 5 }),
    source: () => ({ sha256: sha(FLEETD), bytes: async () => FLEETD }),
  });
  boxes.setKeys({ boat: Buffer.from(JSON.stringify({ provider: "boat", key: KEY })).toString("base64") });
  boxes.wire({ lead: { relay: new LeadRelay(), identify: () => ({ kind: "none" }) as never, maskFor: () => new Masker([]) } });
  setBoxes(boxes);
  const env = { HOME, PATH: `${dirname(process.execPath)}:${process.env.PATH}`, FLEETD_NODE_SOCK: join(home, "node.sock"), TMPDIR: join(home, "tmp", "s1") };
  return { base, s, home, repo, cwd, env, boxes };
}

test("a start that fails once its box exists deletes the box and its record, and the task hears why in plain words", async () => {
  const { s, home, cwd, env, boxes } = await setup();
  const dir = join(home, "hosts", "s-unreached");
  const place = hostedPlace("boat", "s-unreached", dir);
  // Setup made the box, as it does before a session's start.
  expect(await place.run({ cwd, argv: ["true"], timeoutSec: 30, env, scrub: [] })).toMatchObject({ exitCode: 0 });
  expect(s.boxes.size).toBe(1);
  const id = readRecord(dir)!.boxId;
  hostedProbe.probe = async () => {
    throw new Error("the box can't reach Claude at localhost:8317: curl: (7) Failed to connect");
  };
  const failed = await place.start({ fleetd: [], dir, sessionId: "s-unreached", program: "claude", args: [], cwd, env: { ...env, CLAUDE_CODE_OAUTH_TOKEN: "tok-123" } }).catch((e: Error) => e);
  expect(failed).toBeInstanceOf(BoxNotReady);
  expect((failed as Error).message).toContain("a sandbox at fleetd's computers couldn't reach the workspace's Claude account at ");
  expect((failed as Error).message).not.toContain("curl");
  // Claude never started: it fails as a box that didn't come up, so a lead's chat says why and its message is kept;
  // and the box came up, so the provider isn't set aside.
  expect(failed).toBeInstanceOf(HostedDown);
  expect(boxes.usable()).toContain("boat");
  // The line the lead's chat shows for it, from the node's own failure text (sessions/index.ts).
  const line = notStartedLine(`could not start ${env.HOME}/.local/bin/claude: ${(failed as Error).message} (cwd ${cwd})`, 1);
  expect(line).toStartWith("The lead couldn't start: a sandbox at fleetd's computers couldn't reach the workspace's Claude account at ");
  expect(line).toEndWith("It tries again by itself in about 10 minutes, and your message is kept for it.");
  expect(line).not.toContain(home);
  // The box is deleted once, nothing keeps it alive here, and no record is left for the reaper to spare it by.
  expect(s.calls.filter((c) => c.method === "DELETE" && c.path === `/api/v1/sandboxes/${id}`).length).toBe(1);
  expect(s.boxes.size).toBe(0);
  expect(hasBox("s-unreached")).toBe(false);
  expect(hostedBox("s-unreached")).toBeUndefined();
  expect(existsSync(join(dir, "place.json"))).toBe(false);
}, 60_000);

test("fleetd's computers refusing a box for billing sets it aside saying so: the heartbeat's trouble and the next start's words", async () => {
  const { s, home, cwd, env, boxes } = await setup();
  // fleetd's computers answers every create (the template's build box too) with its 402.
  s.fail({ path: /^POST \/api\/v1\/sandboxes$/, status: 402, body: { ok: false, code: "payment_required", message: "Payment required" }, times: 10 });
  const start = (id: string) =>
    hostedPlace("boat", id, join(home, "hosts", id)).start({ fleetd: [], dir: join(home, "hosts", id), sessionId: id, program: "claude", args: [], cwd, env: { ...env, CLAUDE_CODE_OAUTH_TOKEN: "tok-123" } });
  expect(await start("s-bill1").catch((e: Error) => e)).toBeInstanceOf(HostedDown);
  const [trouble] = boxes.trouble();
  expect(trouble).toMatchObject({ provider: "boat", what: "start", reason: "billing", until: expect.any(Number) });
  expect(boxes.trouble()).toHaveLength(1);
  const second = await start("s-bill2").catch((e: Error) => e);
  expect((second as Error).message).toMatch(/^fleetd's computers refused: billing isn't set up on the account \(try again later\); trying again at \d\d:\d\d$/);
  // The hub's fresh word (a key that works again) offers it again at once.
  boxes.retry();
  expect(boxes.trouble()).toEqual([]);
}, 60_000);

test("hostedPlace.start mirrors env.sh before syncIn so git gets the order's GH_TOKEN without workspace credentials", async () => {
  const { base, home, repo, cwd, env, boxes } = await setup();
  const origin = join(base, "origin.git");
  sh(base, `git init -q --bare -b main ${origin}`);
  sh(repo, `git remote add origin ${origin} && git push -q origin main`);

  const id = "s-sync-token";
  const dir = join(home, "hosts", id);
  const sessDir = join(home, "sessions", id);
  mkdirSync(sessDir, { recursive: true, mode: 0o700 });
  deliverOrderVar(home, "p1", "W1", "GH_TOKEN", new TextEncoder().encode("ghs_order_sync_token"));
  const envFile = join(sessDir, "env.sh");
  writeSessionEnv(
    envFile,
    [
      ["BOT_VAR", "from-bot"],
      ["ANTHROPIC_API_KEY", "bot-sync-key"],
    ],
    orderEnvFile(home, "p1", "W1"),
  );

  // Stand-in git binary that records what syncIn's git fetch/clone saw in its environment before running real git.
  const realGit = ["/usr/bin/git", "/usr/local/bin/git", "/opt/homebrew/bin/git"].find((p) => existsSync(p)) ?? Bun.which("git")!;
  const binDir = join(base, "shim-bin");
  mkdirSync(binDir, { recursive: true });
  const gitLog = join(base, "git-env.txt");
  writeFileSync(
    join(binDir, "git"),
    `#!/bin/sh
case " $* " in
  *" fetch "*|*" clone "*)
    printf 'GH_TOKEN=%s|BOT_VAR=%s|ANTHROPIC_API_KEY=%s|OAUTH=%s\\n' "\${GH_TOKEN:-}" "\${BOT_VAR:-}" "\${ANTHROPIC_API_KEY:-}" "\${CLAUDE_CODE_OAUTH_TOKEN:-}" >> '${gitLog}'
    ;;
esac
exec '${realGit}' "$@"
`,
  );
  chmodSync(join(binDir, "git"), 0o755);

  // Confirm env.sh and order.sh are unpacked into the box BEFORE syncIn's git runs (not only later in startIn).
  const events: string[] = [];
  const open = boxes.open.bind(boxes);
  boxes.open = async (r, session) => {
    const box = await open(r, session);
    const run = box.run.bind(box);
    box.run = async (req) => {
      const cmd = req.argv.join(" ");
      if (cmd.includes("tar -C") && cmd.includes("-xf")) events.push("mirror");
      if (cmd.includes("credential.https://github.com.helper")) events.push("syncIn");
      return run(req);
    };
    return box;
  };

  const place = hostedPlace("boat", id, dir);
  const link = await place.start({
    fleetd: [],
    dir,
    sessionId: id,
    program: "claude",
    args: [],
    cwd,
    env: {
      ...env,
      PATH: `${binDir}:${env.PATH}`,
      CLAUDE_CODE_OAUTH_TOKEN: "ws-oauth-secret",
      ANTHROPIC_API_KEY: "ws-anthropic-secret",
      CLAUDE_ENV_FILE: envFile,
    },
  });
  try {
    expect(events.indexOf("mirror")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("syncIn")).toBeGreaterThan(events.indexOf("mirror"));
    const recorded = readFileSync(gitLog, "utf8").trim().split("\n");
    expect(recorded.length).toBeGreaterThan(0);
    expect(recorded[0]).toBe("GH_TOKEN=ghs_order_sync_token|BOT_VAR=from-bot|ANTHROPIC_API_KEY=bot-sync-key|OAUTH=");
    // The order's token renewed at an agent's ask: the order's script goes into the box now, not at the next look.
    expect(mirroredIn(id)).toContain(orderScriptPath(home, "p1", "W1"));
    deliverOrderVar(home, "p1", "W1", "GH_TOKEN", new TextEncoder().encode("ghs_order_renewed_now"));
    const before = events.filter((e) => e === "mirror").length;
    await mirrorNow(id);
    expect(events.filter((e) => e === "mirror").length).toBe(before + 1);
    // No box, nothing to send.
    await mirrorNow("s-no-box");
  } finally {
    await link.detach();
    await place.stop(dir);
  }
}, 60_000);

test("hostedPlace.start fallback setupAgain gets bot and order variables and never sees workspace Claude credentials", async () => {
  const { base, home, cwd, env, boxes } = await setup();
  const id = "s-fallback-setup";
  const dir = join(home, "hosts", id);
  const sessDir = join(home, "sessions", id);
  mkdirSync(sessDir, { recursive: true, mode: 0o700 });
  deliverOrderVar(home, "p1", "W2", "GH_TOKEN", new TextEncoder().encode("ghs_order_setup_token"));
  deliverOrderVar(home, "p1", "W2", "SHARED", new TextEncoder().encode("from-order"));
  const envFile = join(sessDir, "env.sh");
  writeSessionEnv(
    envFile,
    [
      ["BOT_VAR", "from-bot"],
      ["SHARED", "from-bot"],
      ["ANTHROPIC_API_KEY", "bot-setup-key"],
    ],
    orderEnvFile(home, "p1", "W2"),
  );

  // Record a computer-image choice whose snapshot has been deleted at the provider so hostedPlace.start falls back to setupAgain.
  const outFile = join(base, "setup-again-env.txt");
  const procEnvFile = join(base, "setup-again-proc-environ.txt");
  mkdirSync(disksDir(home), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(disksDir(home), `${id}.image.json`),
    JSON.stringify({
      where: "boat",
      ref: "missing-snapshot",
      key: "k1",
      builtAt: "2026-12-10T00:00:00.000Z",
      worktree: false,
      commands: [
        `tr '\\0' '\\n' < /proc/$$/environ > '${procEnvFile}'; printf 'GH_TOKEN=%s\\nBOT_VAR=%s\\nSHARED=%s\\nANTHROPIC_API_KEY=%s\\nOAUTH=%s\\nBASE_URL=%s\\nSESSION=%s\\n' "\${GH_TOKEN:-}" "\${BOT_VAR:-}" "\${SHARED:-}" "\${ANTHROPIC_API_KEY:-}" "\${CLAUDE_CODE_OAUTH_TOKEN:-}" "\${ANTHROPIC_BASE_URL:-}" "\${FLEETD_RUNNER_SESSION:-}" > '${outFile}'`,
      ],
    }),
  );
  await boxes.client("boat").forget!("missing-snapshot");

  const place = hostedPlace("boat", id, dir);
  const link = await place.start({
    fleetd: [],
    dir,
    sessionId: id,
    program: "claude",
    args: [],
    cwd,
    env: {
      ...env,
      CLAUDE_CODE_OAUTH_TOKEN: "ws-oauth-secret",
      ANTHROPIC_API_KEY: "ws-anthropic-secret",
      ANTHROPIC_BASE_URL: "https://ws-proxy.devbox.test",
      FLEETD_RUNNER_SESSION: "marker-secret",
      CLAUDE_ENV_FILE: envFile,
    },
  });
  try {
    expect(readFileSync(outFile, "utf8")).toBe(
      [
        "GH_TOKEN=ghs_order_setup_token",
        "BOT_VAR=from-bot",
        "SHARED=from-order",
        "ANTHROPIC_API_KEY=bot-setup-key",
        "OAUTH=",
        "BASE_URL=",
        "SESSION=",
        "",
      ].join("\n"),
    );
    // Workspace credentials must never even enter the fallback command's initial process environment.
    const procEnv = readFileSync(procEnvFile, "utf8");
    expect(procEnv).not.toContain("ws-oauth-secret");
    expect(procEnv).not.toContain("ws-anthropic-secret");
    expect(procEnv).not.toContain("ws-proxy.devbox.test");
    expect(procEnv).not.toContain("marker-secret");
  } finally {
    await link.detach();
    await place.stop(dir);
  }
}, 60_000);

test("keepMirrored mirrors env-vars.sh once created when included alongside env.sh (adopted hosted sessions)", async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || "/tmp", "adopt-mirror-"));
  const boxRoot = join(dir, "box");
  const sessDir = join(dir, "node", "sessions", "s1");
  mkdirSync(sessDir, { recursive: true });
  mkdirSync(boxRoot, { recursive: true });

  const envFile = join(sessDir, "env.sh");
  const varsFile = sessionVarsPath(envFile);
  writeFileSync(envFile, "export BOT_VAR='old-value'\n", { mode: 0o600 });
  const box: BoxFs = {
    async run(r) {
      const p = Bun.spawnSync(r.argv, { cwd: r.cwd, env: r.env as Record<string, string> });
      return { exitCode: p.exitCode, outputTail: p.stdout.toString() + p.stderr.toString(), timedOut: false };
    },
    async write(path, bytes) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, bytes);
    },
    async read(path) {
      return new Uint8Array(readFileSync(path));
    },
  };

  const stop = keepMirrored(box, [envFile, varsFile], 20, { root: boxRoot });
  try {
    await Bun.sleep(60);
    writeSessionEnv(envFile, [["BOT_VAR", "new-value"]]);
    await Bun.sleep(80);
    expect(existsSync(boxRoot + envFile)).toBe(true);
    expect(existsSync(boxRoot + varsFile)).toBe(true);
    expect(readFileSync(boxRoot + varsFile, "utf8")).toContain("export BOT_VAR='new-value'");
  } finally {
    stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
