import { expect, test } from "bun:test";
import { Masker } from "../../src/node/mask.ts";
import { maskHookAnswer } from "../../src/node/mask_output.ts";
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
  // Uses process substitution (not a pipeline) so `cd` carries between Bash calls.
  expect(parsed.hookSpecificOutput.updatedInput.command).toContain("> >(");

  // Monitor commands are also wrapped with mask-output.
  const mon = maskHookAnswer(
    JSON.stringify({ tool_name: "Monitor", tool_input: { command: "echo watching" } }),
    home,
    "p1",
    "",
    ["fleetd"],
  );
  expect(JSON.parse(mon!).hookSpecificOutput.updatedInput.command).toContain("mask-output");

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

test("fx and gemini relays mask saved secrets in outbound model request bodies", async () => {
  const bodyLine = "DummyBodyLineOne123456789012345678901234567890123456789012345678";
  const key = `-----BEGIN PRIVATE KEY-----\n${bodyLine}\n-----END PRIVATE KEY-----`;
  const masker = new Masker([["APP_KEY", key]]);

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
    const payload = JSON.stringify({ tool_output: key });
    await fetch(`${fxRelay.url}/v1/responses`, { method: "POST", body: payload });
    await fetch(`${gemRelay.url}/v1beta/models/gemini-4-neon:streamGenerateContent`, { method: "POST", body: payload });
    expect(seen).toHaveLength(2);
    for (const body of seen) {
      expect(body).not.toContain(bodyLine);
      expect(body).toContain("***APP_KEY***");
    }
  } finally {
    fxRelay.stop();
    gemRelay.stop();
    upstream.stop(true);
  }
});
