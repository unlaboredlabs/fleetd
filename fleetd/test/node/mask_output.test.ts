import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Masker } from "../../src/node/mask.ts";
import { liveSessionMasker, loadSessionMasker } from "../../src/node/mask_output.ts";
import { deliverOrderVar, orderEnvFile, writeSessionEnv } from "../../src/node/secrets/env.ts";
import { named } from "../../src/node/sandbox/remote/files.ts";
import { claudeRelay, startClaudeRelay } from "../../src/node/runner/host/claude_relay.ts";
import { startKeyRelay } from "../../src/node/runner/host/openai_relay.ts";
import { startRelay } from "../../src/node/runner/host/gemini_relay.ts";
import { scrubConversation, scrubSqliteDb } from "../../src/node/sessions/scrub.ts";

test("claude, codex, and gemini relays mask saved secrets in outbound JSON and nested-JSON model request bodies while passing streaming and unchanged JSON untouched", async () => {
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
      return new Response("data: {\"type\":\"ping\"}\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  const cRelay = startClaudeRelay(`http://127.0.0.1:${upstream.port}`, masker);
  const codexRelay = startKeyRelay(`http://127.0.0.1:${upstream.port}`, "test-key", masker);
  const gemRelay = startRelay(`http://127.0.0.1:${upstream.port}`, (m) => m, masker);
  try {
    const claudePayload = JSON.stringify({ messages: [{ role: "user", content: [{ type: "tool_result", content: `export APP_KEY='${key}'\nSup3r\\$ecret#2024\n` }] }] });
    const codexPayload = JSON.stringify({ output: JSON.stringify({ output_delta: `${key}\nSup3r\\$ecret\\#2024\n` }) });
    const gemPayload = JSON.stringify({ tool_output: `${key}\nSup3r\\$ecret#2024\n` });
    const unchangedPretty = JSON.stringify({ tool_output: '{\n  "name": "app",\n  "big": 12345678901234567890\n}' });
    const r1 = await fetch(`${cRelay.url}/v1/messages`, { method: "POST", body: claudePayload });
    expect(await r1.text()).toBe("data: {\"type\":\"ping\"}\n\n");
    await fetch(`${codexRelay.url}/responses`, { method: "POST", body: codexPayload });
    await fetch(`${gemRelay.url}/v1beta/models/gemini-4-neon:streamGenerateContent`, { method: "POST", body: gemPayload });
    await fetch(`${cRelay.url}/v1/messages`, { method: "POST", body: unchangedPretty });
    expect(seen).toHaveLength(4);
    for (const body of seen.slice(0, 3)) {
      expect(body).not.toContain(bodyLine);
      expect(body).not.toContain("Sup3r");
      expect(body).toContain("***APP_KEY***");
      expect(body).toContain("***META_SEC***");
    }
    expect(seen[3]).toBe(unchangedPretty);
  } finally {
    cRelay.stop();
    codexRelay.stop();
    gemRelay.stop();
    upstream.stop(true);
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
    const masker = loadSessionMasker("", "p1", "o1", envSh);
    expect(masker.empty).toBe(false);
    expect(masker.text("api-secret-123456 and order-secret-987654")).toBe("***API_KEY*** and ***ORDER_TOK***");
    // Plain project vars and HOME are never masked.
    expect(masker.text("/home/devbox plain-value-123456")).toBe("/home/devbox plain-value-123456");

    // Hosted launch env (without FLEETD_MASK_HOME) mirrors only the session's own files, never nodeHome/box.key/project-env.
    const nodeHome = join(dir, "node");
    const sessDir = join(nodeHome, "sessions", "s1");
    const { mkdirSync } = require("node:fs") as typeof import("node:fs");
    mkdirSync(sessDir, { recursive: true });
    const sEnv = join(sessDir, "env.sh");
    const sSettings = join(sessDir, "settings.json");
    writeFileSync(sEnv, "export FOO='bar'\n");
    writeFileSync(sSettings, "{}\n");
    const mirrored = named(["--settings", sSettings], { CLAUDE_ENV_FILE: sEnv, FLEETD_MASK_PROJECT: "p1" }, [nodeHome], []);
    expect(mirrored.every((p) => p.startsWith(sessDir))).toBe(true);
    expect(mirrored.some((p) => p === nodeHome || p.includes("box.key") || p.includes("project-env"))).toBe(false);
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

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("a picture in a saved Grok session stays as it is when its base64 holds a secret's letters by chance, and the secret beside it is masked", () => {
  const dir = mkdtempSync(join(tmpdir(), "fleetd-grok-db-"));
  try {
    mkdirSync(join(dir, "sessions", "s1"), { recursive: true });
    const db = new Database(join(dir, "sessions", "s1", "session.sqlite"));
    // As Grok 2.0.25 keeps a picture its tool read: JSON in a BLOB, which keeps its length.
    db.run("CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");
    const row = (pin: string, data = PNG) =>
      JSON.stringify({ role: "tool", content: [{ type: "tool-result", result: `read ${pin}`, experimental_content: [{ type: "text", text: `https://devbox.test/${pin}.png` }, { type: "image", data, mimeType: "image/png" }] }] });
    // What only claims to be a picture, or shows the secret in its own bytes, is masked; so is one quoted in a tool's text.
    const shows = Buffer.concat([Buffer.from(PNG, "base64"), Buffer.from("the pin is R42m")]).toString("base64");
    const quoted = JSON.stringify({ text: `it says "${PNG}` });
    // So is a path that only starts like one, in a tool's answer, in raw bytes and in a picture's own comment.
    const path = "/9j/projects/screenshots/R42m/output";
    const paths = [JSON.stringify({ role: "tool", content: [{ type: "tool-result", result: path }] }), `\x0a\x26"${path}"`, `\x89PNG\r\n\x1a\n\0\0\0\x2ctEXtSource\0"${path}"`];
    const all = (text: string) => text.replaceAll("R42m", "****");
    const rows = [
      [row("none"), row("none")],
      [row("R42m"), row("****")],
      ...[row("none", "the pin is R42m"), row("none", `see ${PNG}`), row("none", shows), quoted, ...paths].map((text) => [text, all(text)]),
    ] as [string, string][];
    for (const [i, [kept]] of rows.entries()) db.query("INSERT INTO cursorDiskKV VALUES (?, ?)").run(`agentKv:blob:${i}`, Buffer.from(kept));
    scrubConversation({ grok: dir }, [["PIN", "R42m"]], []);
    const after = db.query<{ value: Uint8Array }, []>("SELECT value FROM cursorDiskKV ORDER BY key").all();
    db.close();
    expect(after.map(({ value }) => Buffer.from(value).toString())).toEqual(rows.map(([, cleaned]) => cleaned));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a picture's file beside a saved Antigravity session stays as it is, and the session is masked", () => {
  const dir = mkdtempSync(join(tmpdir(), "fleetd-agy-picture-"));
  try {
    const [brain, conversations] = [join(dir, "antigravity-cli", "brain", "c1"), join(dir, "antigravity-cli", "conversations")];
    // Where Antigravity 1.6.4 keeps one it read, one it was sent and one an MCP tool answered.
    const pictures = [".tempmediaStorage", ".user_uploaded", ".system_generated/steps/1"].map((at) => join(brain, at, "media_0.png"));
    const bytes = Buffer.concat([Buffer.from(PNG, "base64"), Buffer.from("R42m")]);
    for (const picture of pictures) {
      mkdirSync(join(picture, ".."), { recursive: true });
      writeFileSync(picture, bytes);
    }
    mkdirSync(conversations);
    const db = new Database(join(conversations, "c1.db"));
    db.run("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_payload BLOB)");
    db.query("INSERT INTO steps VALUES (1, ?)").run(Buffer.from(`\x0a\x04R42m\x12\x0b${pictures[0]}`, "latin1"));
    scrubConversation({ agy: [dir], named: join(dir, "none"), codex: join(dir, "codex") }, [["PIN", "R42m"]], []);
    const { step_payload } = db.query<{ step_payload: Uint8Array }, []>("SELECT step_payload FROM steps").get()!;
    db.close();
    expect(Buffer.from(step_payload).toString("latin1")).toBe(`\x0a\x04****\x12\x0b${pictures[0]}`);
    for (const picture of pictures) expect(readFileSync(picture).equals(bytes)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Claude's relay masks a late order delivery even when it started with no secrets", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fleetd-claude-mask-"));
  const file = join(dir, "env.sh");
  await writeSessionEnv(file, [], orderEnvFile(dir, "p1", "W7"));
  const upstream = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const masked = (await request.text()).includes("***DEVBOX_LATE_VAR***");
      return new Response(null, { status: masked ? 204 : 400 });
    },
  });
  const env = { HOME: dir, ANTHROPIC_BASE_URL: upstream.url.href };
  const relay = claudeRelay(env, liveSessionMasker(dir, "p1", "W7", file));
  try {
    const body = JSON.stringify({ text: "devbox-fixture-only" });
    const post = () => fetch(`${env.ANTHROPIC_BASE_URL}/v1/messages`, { method: "POST", body });
    expect((await post()).status).toBe(400);
    await deliverOrderVar(dir, "p1", "W7", "DEVBOX_LATE_VAR", Buffer.from("devbox-fixture-only"));
    expect((await post()).status).toBe(204);
  } finally {
    relay?.stop();
    upstream.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("claudeRelay overrides --settings overlay ANTHROPIC_BASE_URL and forwards masked requests to the overlay or ~/.claude/settings.json upstream", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fleetd-claude-relay-"));
  const seen: string[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      seen.push(await req.text());
      return Response.json({ ok: true });
    },
  });
  const masker = new Masker([["APP_KEY", "secret-claude-relay-123456"]]);
  try {
    // 1) Account overlay sets ANTHROPIC_BASE_URL: relay rewrites overlay to relay URL and forwards to account upstream.
    const overlay = join(dir, "settings.json");
    writeFileSync(overlay, JSON.stringify({ env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${upstream.port}` } }));
    const env1: Record<string, string | undefined> = { HOME: dir };
    const r1 = claudeRelay(env1, masker, ["--settings", overlay]);
    expect(r1).toBeDefined();
    try {
      const updated = JSON.parse(readFileSync(overlay, "utf8")) as { env: Record<string, string> };
      expect(updated.env.ANTHROPIC_BASE_URL).toBe(r1!.url);
      expect(env1.ANTHROPIC_BASE_URL).toBe(r1!.url);
      await fetch(`${updated.env.ANTHROPIC_BASE_URL}/v1/messages`, { method: "POST", body: JSON.stringify({ text: "secret-claude-relay-123456" }) });
      expect(seen[0]).toContain("***APP_KEY***");
      expect(seen[0]).not.toContain("secret-claude-relay-123456");
    } finally {
      r1?.stop();
    }

    // 2) Machine ~/.claude/settings.json sets ANTHROPIC_BASE_URL: relay uses it as upstream and overrides it in the overlay.
    const claudeDir = join(dir, ".claude");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${upstream.port}` } }));
    writeFileSync(overlay, JSON.stringify({ env: {} }));
    const env2: Record<string, string | undefined> = { HOME: dir };
    const r2 = claudeRelay(env2, masker, ["--settings", overlay]);
    expect(r2).toBeDefined();
    try {
      const updated = JSON.parse(readFileSync(overlay, "utf8")) as { env: Record<string, string> };
      expect(updated.env.ANTHROPIC_BASE_URL).toBe(r2!.url);
      await fetch(`${updated.env.ANTHROPIC_BASE_URL}/v1/messages`, { method: "POST", body: JSON.stringify({ text: "secret-claude-relay-123456" }) });
      expect(seen[1]).toContain("***APP_KEY***");
      expect(seen[1]).not.toContain("secret-claude-relay-123456");
    } finally {
      r2?.stop();
    }
  } finally {
    upstream.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
