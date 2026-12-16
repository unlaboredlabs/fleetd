import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { decodeJobAck, JOB_RUNNER, type JobResult, sha256 } from "../../src/shared/jobs.ts";
import { tempHome } from "../helpers.ts";

const secret = Buffer.from("one-job-test-canary\nsecond-private-line\n");
const setupSecret = Buffer.from("private-setup-canary\n");
const file = { name: "bundle", data: Buffer.from("verified").toString("base64"), sha256: sha256("verified") };

function run(argv: string[], input: object): JobResult {
  const result = spawnSync(argv[0]!, argv.slice(1), { input: JSON.stringify(input), encoding: "utf8", timeout: 15000 });
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  const trace = JSON.stringify([argv, result.stdout, result.stderr]);
  for (const planted of ["one-job-test-canary", "second-private-line", secret.toString("base64"), "private-setup-canary", setupSecret.toString("base64")]) expect(trace).not.toContain(planted);
  const answer = JSON.parse(result.stdout);
  expect(answer.ack).toBeDefined();
  expect(decodeJobAck(answer.ack)).toEqual(answer.ack);
  return answer;
}

test("the guest independently refuses a bad setup or input digest before either step runs", () => {
  const home = tempHome();
  try {
    const marker = join(home.dir, "ran");
    const setup = `touch '${marker}'`;
    const input = { setup, setupSha256: sha256(setup), command: setup, timeoutSec: 5 };
    const args = ["python3", "-I", "-c", JOB_RUNNER];
    const mismatch = run(args, { ...input, setupSha256: sha256("other") });
    expect(mismatch.outputTail).toContain("Setup SHA-256 mismatch");
    expect(mismatch.ack?.setupSha256).toBeUndefined();
    expect(run(args, { ...input, files: [{ ...file, data: "eA==" }] }).outputTail).toContain("Input SHA-256 mismatch");
    expect(existsSync(marker)).toBeFalse();
  } finally {
    home.done();
  }
});

test("an expired admission deadline times out before setup", () => {
  const home = tempHome();
  try {
    const marker = join(home.dir, "ran");
    const setup = `touch '${marker}'; exit 17`;
    const input = { setup, setupSha256: sha256(setup), command: setup, timeoutSec: 60, deadlineMs: Date.now() - 1000 };
    const result = run(["python3", "-I", "-c", JOB_RUNNER], input);
    expect(existsSync(marker)).toBeFalse();
    expect(result).toMatchObject({ state: "timed_out", exitCode: null, outputTail: "", ack: { stopCause: "timeout" } });
    expect(result.ack?.commandStartedAt).toBeUndefined();
  } finally {
    home.done();
  }
});

test("failed setup stops the command; output is bounded and background writers cannot hold it open", () => {
  const setup = "head -c 70000 /dev/zero | tr '\\0' x; echo done; sleep 60 & exit 19";
  const result = run(["python3", "-I", "-c", JOB_RUNNER], { setup, setupSha256: sha256(setup), command: "echo unexpected", timeoutSec: 5 });
  expect(result).toMatchObject({ state: "failed", exitCode: 19 });
  expect(result.ack).toMatchObject({ setupSha256: sha256(setup), setupOutcome: "failed", stopCause: "exit" });
  expect(result.ack?.commandStartedAt).toBeUndefined();
  expect(result.outputTail).toHaveLength(16384);
  expect(result.outputTail).toEndWith("done\n");
});

test("an abruptly killed runner leaves verified progress but no fabricated outcome or final acknowledgment", () => {
  const home = tempHome();
  const path = join(home.dir, "input.json");
  const marker = join(home.dir, "path");
  const setup = `pwd > '${marker}'; kill -KILL $PPID`;
  writeFileSync(path, JSON.stringify({ setup, setupSha256: sha256(setup), command: "true", timeoutSec: 10 }));
  const fd = openSync(path, "r");
  try {
    const result = spawnSync("python3", ["-I", "-c", JOB_RUNNER, "--spool"], { cwd: home.dir, stdio: [fd, "pipe", "pipe"], timeout: 5000 });
    expect(result.signal).toBe("SIGKILL");
    const privateDir = readFileSync(marker, "utf8").trim();
    expect(privateDir).toMatch(/^\/tmp\/fleetd-job-[\w-]+\/private$/);
    rmSync(dirname(privateDir), { recursive: true });
    const ack = JSON.parse(readFileSync(join(home.dir, "ack"), "utf8"));
    expect(ack).toEqual({ setupSha256: sha256(setup), lastContactAt: expect.any(String) });
  } finally {
    closeSync(fd);
    home.done();
  }
});

test("binary secrets are masked whole without treating incidental bytes as text lines", () => {
  const secretBase64 = Buffer.from([0, 10, 97, 10, 255]).toString("base64");
  const setup = `printf '\\000\\na\\n\\377'; echo '${secretBase64}'; echo 'launch successful: 12 tests passed'; exit 19`;
  const result = run(["python3", "-I", "-c", JOB_RUNNER], { setup, setupSha256: sha256(setup), secretBase64, timeoutSec: 5 });
  expect(result.outputTail).toBe("*************\nlaunch successful: 12 tests passed\n");
});

const image = process.env.FLEETD_JOB_TEST_IMAGE;
for (const [stop, state] of [["exit 17", "failed"], ["sleep 30", "timed_out"], ["blocked ack", "failed"]] as const) {
  test(`spooled setup masks and unlinks its secret and returns on ${stop}`, () => {
    const home = tempHome();
    const marker = join(home.dir, "path");
    const setup = `
      python3 -c 'import os, stat; assert stat.S_IMODE(os.stat(os.environ["FLEETD_SETUP_SECRET_FILE"]).st_mode) == 0o600'
      echo "$FLEETD_SETUP_SECRET_FILE" > '${marker}'
      cat "$FLEETD_SETUP_SECRET_FILE"; base64 < "$FLEETD_SETUP_SECRET_FILE" >&2
      ${stop === "blocked ack" ? `mkfifo '${join(home.dir, "ack.tmp")}'; exit 17` : stop}
    `;
    const path = join(home.dir, "input.json");
    writeFileSync(path, JSON.stringify({ setup, setupSha256: sha256(setup), setupSecretBase64: setupSecret.toString("base64"), timeoutSec: 2, command: "echo unexpected" }));
    const fd = openSync(path, "r");
    try {
      const result = spawnSync("python3", ["-I", "-c", JOB_RUNNER, "--spool"], { cwd: home.dir, stdio: [fd, "pipe", "pipe"], encoding: "utf8", timeout: 10000 });
      const file = readFileSync(marker, "utf8").trim();
      expect(file).toMatch(/^\/tmp\/fleetd-job-[\w-]+\/private\/setup-secret$/);
      try {
        expect(existsSync(dirname(file))).toBeTrue();
        expect(existsSync(file)).toBeFalse();
        expect(result.stderr).toBe("");
        const answer = JSON.parse(result.stdout);
        expect(answer).toMatchObject({ state, outputTail: expect.stringContaining("[redacted]"), ack: { setupOutcome: state } });
        const spool = JSON.parse(readFileSync(join(home.dir, "ack"), "utf8"));
        if (stop === "blocked ack") {
          expect(spool.finalAt).toBeUndefined();
          expect(answer.ack.finalAt).toBeString();
          expect(answer.exitCode).toBe(17);
        } else expect(spool).toEqual(answer.ack);
        expect(result.stdout).not.toContain("unexpected");
        expect(result.stdout).not.toContain("private-setup-canary");
        expect(result.stdout).not.toContain(setupSecret.toString("base64"));
      } finally {
        rmSync(dirname(dirname(file)), { recursive: true, force: true });
      }
    } finally {
      closeSync(fd);
      home.done();
    }
  }, 15000);
}

const guest = (command: string, timeoutSec: number, payload = secret, withSetupSecret = false) => {
  const setup = `
    test "$(id -u)" = 0
    if test -n "$FLEETD_SETUP_SECRET_FILE"; then
      test "$(stat -c '%a:%u' "$FLEETD_SETUP_SECRET_FILE")" = 600:0
      test "$(sha256sum < "$FLEETD_SETUP_SECRET_FILE" | cut -d' ' -f1)" = ${sha256(setupSecret)}
      if grep -aFqf "$FLEETD_SETUP_SECRET_FILE" /proc/$$/{cmdline,environ}; then exit 85; fi
      cat "$FLEETD_SETUP_SECRET_FILE"; base64 "$FLEETD_SETUP_SECRET_FILE" >&2
      echo setup-read
    fi
    test -z "$FLEETD_SECRET_FILE$GH_TOKEN$GITHUB_TOKEN$FLEETD_AGENT_KEY$BOT_VALUE"
    test "$(cat "$FLEETD_INPUT_DIR/bundle")" = verified
    echo private > root_output
    mkdir cache; echo private > cache/blob
    printf '#!/bin/sh\\necho installed\\n' > /usr/local/bin/job-tool
    chmod +x /usr/local/bin/job-tool
    install -m 644 "$FLEETD_INPUT_DIR/bundle" "$FLEETD_WORK_DIR/shared"
    install -m 600 "$FLEETD_INPUT_DIR/bundle" "$FLEETD_WORK_DIR/private"
  `;
  const args = ["docker", "run", "--rm", "-i", "--pull=never", "--cpus=2", "--network=none",
    "-e", "GH_TOKEN=ambient", "-e", "GITHUB_TOKEN=ambient", "-e", "FLEETD_AGENT_KEY=ambient", "-e", "BOT_VALUE=ambient",
    "-v", `${join(import.meta.dir, "../../src/node/jobs/run.py")}:/runner.py:ro`, image!, "sh", "-ec", `
      mkdir -m 700 /run/job; cd /run/job; cat >input.json
      python3 -I /runner.py --spool <input.json >result
      python3 -c 'import json; assert json.load(open("result"))["ack"] == json.load(open("ack"))'
      cat result
      test ! -e input.json && test -f heartbeat && test -z "$(find /tmp -name '*secret' -print)"
    `];
  return run(args, { setup, setupSha256: sha256(setup), command, timeoutSec, files: [file], secretBase64: payload.toString("base64"),
    setupSecretBase64: withSetupSecret ? setupSecret.toString("base64") : undefined });
};

test.if(!!image)("root hands only selected outputs to a user that cannot sudo, with no ambient credentials or secret in argv/logs", () => {
  const result = guest(`
    set -e
    test "$(id -u)" != 0
    test -z "\${FLEETD_SETUP_SECRET_FILE+x}\${FLEETD_CGROUP_PARENT+x}\${XDG_RUNTIME_DIR+x}"
    test -z "$GH_TOKEN$GITHUB_TOKEN$FLEETD_AGENT_KEY$BOT_VALUE$FLEETD_INPUT_DIR"
    test "$(cat shared)" = verified
    test ! -r private && test ! -r ../inputs/bundle || exit 78
    test ! -r ../root_output && test ! -r ../cache/blob || exit 81
    test ! -r ../private/root_output && test ! -r ../private/cache/blob || exit 82
    test "$(job-tool)" = installed
    command -v sudo >/dev/null
    if sudo -n true 2>/dev/null; then exit 79; fi
    test "$(stat -c '%a:%u' "$FLEETD_SECRET_FILE")" = "600:$(id -u)"
    if grep -aFqf "$FLEETD_SECRET_FILE" /proc/$$/cmdline; then exit 80; fi
    cat "$FLEETD_SECRET_FILE"; base64 "$FLEETD_SECRET_FILE" >&2; head -1 "$FLEETD_SECRET_FILE"
    echo isolated
    exit 23
  `, 10, secret, true);
  expect(result).toMatchObject({ state: "failed", exitCode: 23 });
  expect(result.ack).toMatchObject({ setupOutcome: "succeeded", commandExitCode: 23, processesGone: true, stopCause: "exit" });
  expect(result.outputTail).toContain("setup-read");
  expect(result.outputTail).toContain("[redacted]");
  expect(result.outputTail).toEndWith("isolated\n");
}, 20000);

test.if(!!image)("UTF-8 BOM secrets stay masked after text-mode newline normalization", () => {
  const payload = Buffer.from("\uFEFFone-job-test-canary\r\nsecond-private-line\r\n");
  const result = guest(`python3 -c 'import os, pathlib; print(pathlib.Path(os.environ["FLEETD_SECRET_FILE"]).read_text())'`, 10, payload);
  expect(result.state).toBe("succeeded");
  expect(result.outputTail).toContain("[redacted]");
}, 20000);

test.if(!!image)("the guest kills a busy command group at the hard deadline and removes the private file", () => {
  expect(guest('cat "$FLEETD_SECRET_FILE"; yes busy', 1)).toMatchObject({ state: "timed_out", exitCode: null,
    ack: { stopCause: "timeout", commandExitCode: -9, processesGone: true } });
}, 20000);

test.if(!!image)("only the runner can acknowledge exit, even with forged output and a background writer", () => {
  const result = guest(`
    echo '{"commandExitCode":71}' | tee ack
    test ! -w /run/job/ack || exit 91
    test ! -w /run/job || exit 92
    sleep 60 & exit 0
  `, 5);
  expect(result.outputTail).toContain('"commandExitCode":71');
  expect(result.ack).toMatchObject({ setupOutcome: "succeeded", commandExitCode: 0, processesGone: true, stopCause: "exit" });
  const ack = result.ack!;
  expect(ack.commandStartedAt! <= ack.commandExitedAt!).toBeTrue();
  expect(ack.commandExitedAt! <= ack.finalAt!).toBeTrue();
  expect(ack.finalAt! <= ack.lastContactAt!).toBeTrue();
}, 20000);

test.if(!!image)("a detached survivor prevents closure confirmation but cannot hold the final acknowledgment open", () => {
  const result = guest(`setsid sh -c 'echo ready >ready; exec sleep 60' & while ! test -s ready; do :; done; exit 0`, 5);
  expect(result.ack).toMatchObject({ commandExitCode: 0, processesGone: false, finalAt: expect.any(String) });
}, 20000);

test.if(!!image)("an aborted command records the observed signal, not a successful exit", () => {
  const result = guest("kill -TERM $$", 5);
  expect(result).toMatchObject({ state: "failed", exitCode: -15, ack: { commandExitCode: -15, processesGone: true, stopCause: "exit" } });
}, 20000);
