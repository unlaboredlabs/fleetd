import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Masker } from "../../src/node/mask.ts";
import { loadSessionMasker, maskedCommand, maskHookAnswer } from "../../src/node/mask_output.ts";
import { startKeyRelay } from "../../src/node/runner/host/fx_relay.ts";
import { startRelay } from "../../src/node/runner/host/gemini_relay.ts";
import { scrubSqliteDb } from "../../src/node/sessions/scrub.ts";

test("maskHookAnswer wraps Bash commands with mask-output and denies Read/Grep on env.sh", () => {
  const home = "/tmp/fleetd-test-home";
  const bash = maskHookAnswer(
    JSON.stringify({ tool_name: "Bash", tool_input: { command: 'cat "$CLAUDE_ENV_FILE"' } }),
    home,
    "p1",
    "",
    ["fleetd"],
  );
  expect(bash).toBeDefined();
  const parsed = JSON.parse(bash!);
  expect(parsed.hookSpecificOutput.updatedInput.command).toContain("mask-output");
  expect(parsed.hookSpecificOutput.updatedInput.command).toContain('cat "$CLAUDE_ENV_FILE"');
  // Uses a FIFO so it works in both bash and zsh, preserves `cd`, and doesn't hang on background jobs.
  expect(parsed.hookSpecificOutput.updatedInput.command).toContain("mkfifo");

  // Monitor commands chain BOTH mask-output and monitor-pace in one pipeline.
  const mon = maskHookAnswer(
    JSON.stringify({ tool_name: "Monitor", tool_input: { command: "echo watching" } }),
    home,
    "p1",
    "",
    ["fleetd"],
  );
  const monCmd = JSON.parse(mon!).hookSpecificOutput.updatedInput.command;
  expect(monCmd).toContain("mask-output");
  expect(monCmd).toContain("monitor-pace");

  // Already-wrapped commands are left alone.
  expect(
    maskHookAnswer(
      JSON.stringify({ tool_name: "Bash", tool_input: { command: parsed.hookSpecificOutput.updatedInput.command } }),
      home,
      "p1",
      "",
      ["fleetd"],
    ),
  ).toBeUndefined();

  // Direct Read/Grep on session env.sh is denied; normal files are allowed.
  const denied = maskHookAnswer(
    JSON.stringify({ tool_name: "Read", tool_input: { file_path: `${home}/sessions/s1/env.sh` } }),
    home,
    "p1",
    "",
    ["fleetd"],
  );
  expect(JSON.parse(denied!).hookSpecificOutput.permissionDecision).toBe("deny");
  expect(
    maskHookAnswer(
      JSON.stringify({ tool_name: "Read", tool_input: { file_path: "/work/repo/README.md" } }),
      home,
      "p1",
      "",
      ["fleetd"],
    ),
  ).toBeUndefined();
});

test("fx and gemini relays mask saved secrets in outbound JSON and nested-JSON model request bodies", async () => {
  const bodyLine = "DummyBodyLineOne123456789012345678901234567890123456789012345678";
  const key = `-----BEGIN PRIVATE KEY-----\n${bodyLine}\n-----END PRIVATE KEY-----`;
  const meta = "Sup3r$ecret#2024";
  const masker = new Masker([["APP_KEY", key], ["META_SEC", meta]]);

  const seen: string[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      seen.push(await req.text());
      return Response.json({ ok: true });
    },
  });
  const fxRelay = startKeyRelay(`http://127.0.0.1:${upstream.port}`, "test-key", masker);
  const gemRelay = startRelay(`http://127.0.0.1:${upstream.port}`, (m) => m, masker);
  try {
    // Nested JSON string as fx sends `function_call_output.output`, with zsh/bash `printf %q` backslashes.
    const fxPayload = JSON.stringify({ output: JSON.stringify({ output_delta: `${key}\nSup3r\\$ecret\\#2024\n` }) });
    const gemPayload = JSON.stringify({ tool_output: `${key}\nSup3r\\$ecret#2024\n` });
    const unchangedPretty = JSON.stringify({ tool_output: '{\n  "name": "app",\n  "big": 12345678901234567890\n}' });
    await fetch(`${fxRelay.url}/v1/responses`, { method: "POST", body: fxPayload });
    await fetch(`${gemRelay.url}/v1beta/models/gemini-4-neon:streamGenerateContent`, { method: "POST", body: gemPayload });
    await fetch(`${fxRelay.url}/v1/responses`, { method: "POST", body: unchangedPretty });
    expect(seen).toHaveLength(3);
    for (const body of seen.slice(0, 2)) {
      expect(body).not.toContain(bodyLine);
      expect(body).not.toContain("Sup3r");
      expect(body).toContain("***APP_KEY***");
      expect(body).toContain("***META_SEC***");
    }
    expect(seen[2]).toBe(unchangedPretty);
  } finally {
    fxRelay.stop();
    gemRelay.stop();
    upstream.stop(true);
  }
});

test("maskedCommand returns output, preserves cd, and returns immediately for background jobs under both bash and zsh", () => {
  for (const shell of ["bash", ...(Bun.which("zsh") ? ["zsh"] : [])]) {
    const normal = maskedCommand("cd /tmp; echo HELLO_WORLD", ["sh", "-c", "cat", "x"], "/nonexistent", "p1");
    const r1 = Bun.spawnSync([shell, "-c", `${normal}; echo "cwd=$PWD"`]);
    expect(r1.exitCode).toBe(0);
    expect(r1.stdout.toString()).toContain("HELLO_WORLD");
    expect(r1.stdout.toString()).toContain("cwd=/tmp");

    const cmd = maskedCommand("sleep 3 >/dev/null 2>&1 & echo bg1", ["sh", "-c", "cat", "x"], "/nonexistent", "p1");
    const t0 = Date.now();
    const res = Bun.spawnSync([shell, "-c", cmd]);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(res.exitCode).toBe(0);
    expect(res.stdout.toString()).toContain("bg1");
  }
});

test("loadSessionMasker falls back to parsing only # fleetd:secret exports and sourced order scripts on hosted boxes", () => {
  const dir = mkdtempSync(join(tmpdir(), "fleetd-hosted-mask-"));
  try {
    const orderSh = join(dir, "order.sh");
    const envSh = join(dir, "env.sh");
    writeFileSync(orderSh, "export ORDER_TOK='order-secret-987654'\n");
    writeFileSync(
      envSh,
      `export HOME='/home/devbox'\nexport PLAIN_VAR='plain-value-123456'\nexport API_KEY='api-secret-123456' # fleetd:secret\nif [ -r '${orderSh}' ]; then . '${orderSh}'; fi\n`,
    );
    const masker = loadSessionMasker(join(dir, "missing-node-home"), "p1", "o1", envSh);
    expect(masker.empty).toBe(false);
    expect(masker.text("api-secret-123456 and order-secret-987654")).toBe("***API_KEY*** and ***ORDER_TOK***");
    // Plain project vars and HOME are never masked.
    expect(masker.text("/home/devbox plain-value-123456")).toBe("/home/devbox plain-value-123456");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scrubSqliteDb scrubs secrets from BLOB columns in a real-shaped agy conversations db", () => {
  const dir = mkdtempSync(join(tmpdir(), "fleetd-agy-db-"));
  try {
    const dbPath = join(dir, "conv.db");
    const bodyLine = "DummyBodyLineOne123456789012345678901234567890123456789012345678";
    const key = `-----BEGIN PRIVATE KEY-----\n${bodyLine}\n-----END PRIVATE KEY-----`;
    const db = new Database(dbPath);
    db.run("CREATE TABLE steps (step_id TEXT PRIMARY KEY, step_payload BLOB, metadata BLOB)");
    db.run("CREATE TABLE gen_metadata (id INTEGER PRIMARY KEY, data BLOB)");
    db.query("INSERT INTO steps (step_id, step_payload, metadata) VALUES (?, ?, ?)").run(
      "step-1",
      Buffer.from(`\x0a\x40${key}\x12\x02ok`, "latin1"),
      Buffer.from("meta", "latin1"),
    );
    db.query("INSERT INTO gen_metadata (id, data) VALUES (?, ?)").run(1, Buffer.from(`pre:${bodyLine}:post`, "latin1"));
    db.close();

    expect(readFileSync(dbPath).includes(Buffer.from(bodyLine))).toBe(true);
    const masker = new Masker([["APP_KEY", key]]);
    expect(scrubSqliteDb(dbPath, masker)).toBe(true);
    expect(readFileSync(dbPath).includes(Buffer.from(bodyLine))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
