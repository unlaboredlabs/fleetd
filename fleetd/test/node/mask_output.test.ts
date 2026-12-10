import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Masker } from "../../src/node/mask.ts";
import { loadSessionMasker, maskedCommand, maskHookAnswer } from "../../src/node/mask_output.ts";
import { startKeyRelay } from "../../src/node/runner/host/fx_relay.ts";
import { startRelay } from "../../src/node/runner/host/gemini_relay.ts";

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
  // Uses dedicated fd + process substitution so `cd` carries between Bash calls and background jobs return immediately.
  expect(parsed.hookSpecificOutput.updatedInput.command).toContain("exec 3> >(");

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
    await fetch(`${fxRelay.url}/v1/responses`, { method: "POST", body: fxPayload });
    await fetch(`${gemRelay.url}/v1beta/models/gemini-4-neon:streamGenerateContent`, { method: "POST", body: gemPayload });
    expect(seen).toHaveLength(2);
    for (const body of seen) {
      expect(body).not.toContain(bodyLine);
      expect(body).not.toContain("Sup3r");
      expect(body).toContain("***APP_KEY***");
      expect(body).toContain("***META_SEC***");
    }
  } finally {
    fxRelay.stop();
    gemRelay.stop();
    upstream.stop(true);
  }
});

test("maskedCommand returns immediately for background jobs and preserves cd", () => {
  const cmd = maskedCommand("cd /tmp; sleep 3 >/dev/null 2>&1 & echo ok", ["sh", "-c", "cat", "x"], "/nonexistent", "p1");
  const t0 = Date.now();
  const res = Bun.spawnSync(["bash", "-c", `${cmd}; echo "cwd=$PWD"`]);
  expect(Date.now() - t0).toBeLessThan(1500);
  expect(res.exitCode).toBe(0);
  expect(res.stdout.toString()).toContain("cwd=/tmp");
});

test("loadSessionMasker falls back to parsing env.sh and sourced order script on hosted boxes", () => {
  const dir = mkdtempSync(join(tmpdir(), "fleetd-hosted-mask-"));
  try {
    const orderSh = join(dir, "order.sh");
    const envSh = join(dir, "env.sh");
    writeFileSync(orderSh, "export ORDER_TOK='order-secret-987654'\n");
    writeFileSync(envSh, `export API_KEY='api-secret-123456'\nif [ -r '${orderSh}' ]; then . '${orderSh}'; fi\n`);
    const masker = loadSessionMasker(join(dir, "missing-node-home"), "p1", "o1", envSh);
    expect(masker.empty).toBe(false);
    expect(masker.text("api-secret-123456 and order-secret-987654")).toBe("***API_KEY*** and ***ORDER_TOK***");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
