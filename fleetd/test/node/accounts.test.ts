// Claude accounts, the hub's model list and 1Password tokens through the node's session calls: sealed to the node's
// box key, kept in the Rust node's files, tested against a stand-in claude, a stand-in Models API and a fake
// `@1password/sdk` (no real login, token or account anywhere), with every secret masked out of what comes back.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HELPER, installDir, SDK_VERSION } from "../../src/node/actions/onepassword.ts";
import { applyOpenaiKey, geminiVars, held, hubModels, openaiVars, OPENAI_KEY_UNKNOWN, OPENAI_NO_CREDIT, OPENAI_SPEND_LIMIT, tried, tryModel, tryOpenaiKey } from "../../src/node/actions/accounts.ts";
import { KEY_NO_CREDIT, plainRefusal, TOKEN_REFUSED, TOKEN_REFUSED_FIX } from "../../src/hub/claude_accounts/refusal.ts";
import { loadOrCreateBoxKey } from "../../src/node/identity.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { fingerprintOf } from "../../src/node/secrets/files.ts";
import { tempHome } from "../helpers.ts";
import { hubCalls, sealer } from "./session-kit.ts";

const home = tempHome();
const nodeHome = join(home.dir, "node");
const boxKey = loadOrCreateBoxKey(nodeHome);
const sealed = sealer(boxKey);
const claude = join(home.dir, "claude");
let service: SessionService;
const { call, ok } = hubCalls(() => service);
const alice = { kind: "person", personId: "p_aaaaaaaa" };

beforeAll(async () => {
  // A stand-in claude: it says what credential it got, and works only for the right one.
  writeFileSync(
    claude,
    `#!/bin/sh
case "$2" in Reply*) printf '%s\\n' "$@" > "$0.argv" ;; esac
if [ -n "$ANTHROPIC_API_KEY" ] || [ -n "$ANTHROPIC_BASE_URL" ]; then echo '{"is_error":true,"result":"machine login leaked"}'; exit 1; fi
if [ "$CLAUDE_CODE_OAUTH_TOKEN" = "tok-alice" ]; then echo '{"is_error":false,"result":"OK"}'; exit 0; fi
echo "{\\"is_error\\":true,\\"result\\":\\"Invalid token $CLAUDE_CODE_OAUTH_TOKEN\\"}"; exit 1
`,
  );
  chmodSync(claude, 0o755);
  service = await SessionService.start({
    home: nodeHome,
    claudeEnv: join(home.dir, "claude.env"),
    baseEnv: { HOME: home.dir, PATH: process.env.PATH ?? "/usr/bin:/bin", ANTHROPIC_API_KEY: "machine-key" },
    claudeBin: claude,
    fleetd: ["/bin/false"],
    boxKey,
  });
});

afterAll(async () => {
  await service.stopAll();
  home.done();
});

test("a person's subscription is saved sealed, in the Rust node's file, and forgotten", async () => {
  const saved = await ok("claude_account_secret", { account: alice, set: { sealed: sealed("tok-alice\n") } });
  expect(saved).toEqual({ kind: "claude_account_saved", fingerprint: fingerprintOf("tok-alice") });
  const file = join(nodeHome, "claude-accounts", "p_aaaaaaaa.json");
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ value: "tok-alice" });
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(statSync(join(nodeHome, "claude-accounts")).mode & 0o777).toBe(0o700);
  // Another machine's box, or two lines, is refused without showing the value.
  const other = loadOrCreateBoxKey(join(home.dir, "other"));
  const wrong = await call("claude_account_secret", { account: alice, set: { sealed: Buffer.from(other.seal(Buffer.from("tok-x"))).toString("base64") } });
  expect(wrong.result).toMatchObject({ err: { code: "invalid", message: expect.stringContaining("not sealed to this machine") } });
  const two = await call("claude_account_secret", { account: alice, set: { sealed: sealed("tok\nmore") } });
  expect(JSON.stringify(two.result)).toContain("one line");
  expect(JSON.stringify(two.result)).not.toContain("more");
  // A person's token takes no endpoint.
  expect((await call("claude_account_secret", { account: alice, set: { endpoint: "https://gw.devbox.example" } })).result).toMatchObject({ err: { code: "invalid" } });
});

test("the team's Gemini key is kept sealed with its endpoint, in a file of its own, and forgotten", async () => {
  const saved = await ok("gemini_key", { set: { sealed: sealed("gem-team\n"), endpoint: "https://gw.devbox.example" } });
  expect(saved).toEqual({ kind: "gemini_key_saved", fingerprint: fingerprintOf("gem-team") });
  const file = join(nodeHome, "gemini-key.json");
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ value: "gem-team", endpoint: "https://gw.devbox.example" });
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(geminiVars(nodeHome)).toEqual([
    ["GEMINI_API_KEY", "gem-team"],
    ["GOOGLE_GEMINI_BASE_URL", "https://gw.devbox.example"],
  ]);
  // Never a Claude account: the runner's probe never picks it.
  expect(held(nodeHome)?.kind).not.toBe("gemini");
  const two = await call("gemini_key", { set: { sealed: sealed("gem\nmore") } });
  expect(JSON.stringify(two.result)).toContain("one line");
  expect(JSON.stringify(two.result)).not.toContain("more");
  expect(await ok("gemini_key", {})).toEqual({ kind: "gemini_key_saved" });
  expect(existsSync(file)).toBe(false);
  expect(geminiVars(nodeHome)).toEqual([]);
});

test("an account's Test runs claude on that account alone, and masks what claude echoes", async () => {
  expect(await ok("claude_account_test", { account: alice })).toEqual({ kind: "claude_account_tested", ok: true });
  // Its settings put the account over whatever the machine's claude settings name, as a session's do.
  const argv = readFileSync(`${claude}.argv`, "utf8").split("\n");
  const settings = JSON.parse(argv[argv.indexOf("--settings") + 1]!);
  expect(settings).toMatchObject({ autoMemoryEnabled: false, env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com", ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "" } });
  expect(settings.env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
  await ok("claude_account_secret", { account: { kind: "person", personId: "p_bbbbbbbb" }, set: { sealed: sealed("tok-bob-wrong") } });
  const bob = await ok("claude_account_test", { account: { kind: "person", personId: "p_bbbbbbbb" } });
  expect(bob).toEqual({ kind: "claude_account_tested", ok: false, error: "Invalid token ***CLAUDE_CODE_OAUTH_TOKEN***" });
  const none = await ok("claude_account_test", { account: { kind: "person", personId: "p_cccccccc" } });
  expect(none.ok).toBe(false);
  expect(none.error).toContain("p_cccccccc's subscription");
  expect(() => tried(false, "", "boom")).toThrow("boom");
});

test("the workspace's key keeps its endpoint, lists the gateway's models, and reseals to another machine", async () => {
  let seen = null as string | null;
  const api = Bun.serve({
    port: 0,
    fetch(req) {
      seen = req.headers.get("x-api-key");
      return Response.json({ data: [{ id: "claude-opus-5-5", display_name: "Claude Opus 5.5" }, { id: "claude-haiku-5-5" }] });
    },
  });
  try {
    expect((await ok("claude_models")).error).toBe("this machine holds no workspace API key");
    await ok("claude_account_secret", { account: { kind: "hub" }, set: { sealed: sealed("sk-hub") } });
    const endpoint = `http://127.0.0.1:${api.port}/`;
    const kept = await ok("claude_account_secret", { account: { kind: "hub" }, set: { endpoint } });
    expect(kept.fingerprint).toBe(fingerprintOf("sk-hub"));
    expect(JSON.parse(readFileSync(join(nodeHome, "claude-accounts", "hub.json"), "utf8"))).toEqual({ value: "sk-hub", endpoint });
    expect(await ok("claude_models")).toEqual({
      kind: "claude_models",
      models: [{ id: "claude-opus-5-5", displayName: "Claude Opus 5.5" }, { id: "claude-haiku-5-5" }],
    });
    expect(seen).toBe("sk-hub");
  } finally {
    api.stop(true);
  }
  expect(await ok("claude_account_secret", { account: { kind: "hub" } })).toEqual({ kind: "claude_account_saved" });
  expect(existsSync(join(nodeHome, "claude-accounts", "hub.json"))).toBe(false);
});

test("claude_models lists the Gemini and OpenAI endpoints' served models with pagination and key masking", async () => {
  let geminiKeySeen = null as string | null;
  let openaiAuthSeen = null as string | null;
  const api = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1beta/models") {
        geminiKeySeen = req.headers.get("x-goog-api-key");
        if (url.searchParams.get("pageToken") === "p2") {
          // Only a model that takes generateContent and isn't for speech, images or embeddings answers a chat turn.
          return Response.json({
            models: [
              { name: "models/gemini-4-hydrogen-high", supportedGenerationMethods: ["generateContent", "countTokens"] },
              { name: "models/gemini-embedding-001", supportedGenerationMethods: ["embedContent", "countTokens"] },
              { name: "models/gemini-4-hydrogen-preview-tts", supportedGenerationMethods: ["generateContent", "countTokens"] },
              { name: "models/imagen-4.0-generate-001", supportedGenerationMethods: ["predict"] },
            ],
          });
        }
        return Response.json({
          models: [{ name: "models/gemini-4-neon-high", displayName: "Gemini 4 Neon High" }],
          nextPageToken: "p2",
        });
      }
      if (url.pathname === "/models") {
        openaiAuthSeen = req.headers.get("authorization");
        return Response.json({ data: [{ id: "gpt-6.2-sol" }, { id: "gpt-6.1-terra" }] });
      }
      return new Response("not found", { status: 404 });
    },
  });
  try {
    expect((await ok("claude_models", { provider: "google" })).error).toBe("this machine holds no Gemini key");
    expect((await ok("claude_models", { provider: "openai" })).error).toBe("this machine holds no OpenAI key");
    const endpoint = `http://127.0.0.1:${api.port}`;
    await ok("gemini_key", { set: { sealed: sealed("gem-secret-key"), endpoint } });
    await ok("openai_key", { set: { sealed: sealed("sk-openai-secret"), endpoint } });

    expect(await ok("claude_models", { provider: "google" })).toEqual({
      kind: "claude_models",
      models: [
        { id: "gemini-4-neon-high", displayName: "Gemini 4 Neon High" },
        { id: "gemini-4-hydrogen-high", chat: true },
        { id: "gemini-embedding-001" },
        { id: "gemini-4-hydrogen-preview-tts" },
        { id: "imagen-4.0-generate-001" },
      ],
    });
    expect(geminiKeySeen).toBe("gem-secret-key");

    expect(await ok("claude_models", { provider: "openai" })).toEqual({
      kind: "claude_models",
      models: [{ id: "gpt-6.2-sol" }, { id: "gpt-6.1-terra" }],
    });
    expect(openaiAuthSeen).toBe("Bearer sk-openai-secret");
  } finally {
    api.stop(true);
  }
  await ok("gemini_key");
  await ok("openai_key");
});

test("only Anthropic's own Models API marks its models as chat models; a gateway's list says nothing", async () => {
  const temp = tempHome();
  const home = temp.dir;
  mkdirSync(join(home, "claude-accounts"), { recursive: true });
  const asked: string[] = [];
  const fetcher = (async (url: string) => {
    asked.push(url);
    return Response.json({ data: [{ id: "claude-opus-5-5" }] });
  }) as unknown as typeof fetch;
  writeFileSync(join(home, "claude-accounts", "hub.json"), JSON.stringify({ value: "sk-hub" }), { mode: 0o600 });
  expect(await hubModels(home, fetcher)).toEqual([{ id: "claude-opus-5-5", chat: true }]);
  writeFileSync(join(home, "claude-accounts", "hub.json"), JSON.stringify({ value: "sk-hub", endpoint: "http://proxy.devbox.test:8317" }), { mode: 0o600 });
  expect(await hubModels(home, fetcher)).toEqual([{ id: "claude-opus-5-5" }]);
  expect(asked).toEqual(["https://api.anthropic.com/v1/models?limit=1000", "http://proxy.devbox.test:8317/v1/models?limit=1000"]);
  temp.done();
});

const FAKE_TOKEN = "ops_devbox-fake-service-account";
/** The Rust tests' fake `@1password/sdk` (browser/onepassword.rs `fake_sdk`), at the pinned version. */
function fakeSdk(): boolean {
  if (Bun.spawnSync(["node", "--version"]).exitCode !== 0) return false;
  const sdk = join(installDir(nodeHome), "node_modules/@1password/sdk");
  mkdirSync(sdk, { recursive: true });
  writeFileSync(join(sdk, "package.json"), JSON.stringify({ name: "@1password/sdk", version: SDK_VERSION, type: "module", main: "index.js" }));
  writeFileSync(
    join(sdk, "index.js"),
    `export class RateLimitExceededError extends Error {}
export async function createClient({ auth }) {
  if (auth !== "${FAKE_TOKEN}") throw new Error(\`invalid service account token \${auth}\`);
  if (process.env.OP_SERVICE_ACCOUNT_TOKEN !== undefined) throw new Error("the token is in the environment");
  return {
    vaults: { list: async () => [{ id: "v1", title: "Agents" }, { id: "v2", title: "Shared" }] },
    items: {
      list: async (vault) => vault === "v1"
        ? [{ id: "i1", title: "Shop", category: "Login", websites: [{ url: "https://shop.devbox.test/login" }] }]
        : [{ id: "i2", title: "Visa", category: "CreditCard", websites: [] }],
    },
  };
}
`,
  );
  return true;
}

test("a 1Password token is saved, tested and lists cards through the Rust node's own helper, masked", async () => {
  expect(HELPER).toContain('import { createClient, RateLimitExceededError } from "@1password/sdk";');
  expect(HELPER.endsWith("}\n")).toBe(true);
  const none = await ok("onepassword_test", { personId: "p_aaaaaaaa" });
  expect(none).toEqual({ kind: "onepassword_tested", vaults: [], error: "this machine holds no 1Password token of yours: save it again while it is online" });
  if (!fakeSdk()) return console.log("no Node.js here: the 1Password helper isn't tried");
  const saved = await ok("onepassword_token", { personId: "p_aaaaaaaa", sealed: sealed(FAKE_TOKEN) });
  expect(saved).toEqual({ kind: "onepassword_saved", fingerprint: fingerprintOf(FAKE_TOKEN) });
  const before = process.env.OP_SERVICE_ACCOUNT_TOKEN;
  process.env.OP_SERVICE_ACCOUNT_TOKEN = "ops_the-nodes-own";
  try {
    expect(await ok("onepassword_test", { personId: "p_aaaaaaaa" })).toEqual({ kind: "onepassword_tested", vaults: ["Agents", "Shared"] });
  } finally {
    if (before === undefined) delete process.env.OP_SERVICE_ACCOUNT_TOKEN;
    else process.env.OP_SERVICE_ACCOUNT_TOKEN = before;
  }
  expect(await ok("onepassword_cards", { personId: "p_aaaaaaaa" })).toEqual({
    kind: "onepassword_carded",
    cards: [{ ref: "op://Shared/Visa", title: "Visa", vault: "Shared" }],
  });
  expect(readFileSync(join(installDir(nodeHome), "resolve.mjs"), "utf8")).toBe(HELPER);
  // A token 1Password refuses comes back in its words, the token itself masked.
  await ok("onepassword_token", { personId: "p_bbbbbbbb", sealed: sealed("ops_devbox-wrong-token") });
  const refused = await ok("onepassword_test", { personId: "p_bbbbbbbb" });
  expect(refused).toEqual({ kind: "onepassword_tested", vaults: [], error: "1Password: invalid service account token ***OP_SERVICE_ACCOUNT_TOKEN***" });
  expect(await ok("onepassword_token", { personId: "p_bbbbbbbb" })).toEqual({ kind: "onepassword_saved" });
});

// S3 of the Nov 26 sweep: an invalid workspace key was saved anyway. The workspace now has the node try a sealed key
// it doesn't keep first, on the endpoint's free model list.
test("a workspace key is tried before it is saved: a refusal says so, and the key is kept nowhere", async () => {
  const api = Bun.serve({
    port: 0,
    fetch: (req) =>
      req.headers.get("x-api-key") === "sk-good"
        ? Response.json({ data: [{ id: "claude-haiku" }] })
        : new Response('{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}', { status: 401 }),
  });
  try {
    const endpoint = `http://127.0.0.1:${api.port}`;
    const bad = await ok("claude_account_test", { account: { kind: "hub" }, trial: { sealed: sealed("sk-bad"), endpoint } });
    expect(bad).toMatchObject({ kind: "claude_account_tested", ok: false, refused: true });
    expect(bad.error).toContain("HTTP 401");
    expect(bad.error).not.toContain("sk-bad");
    expect(await ok("claude_account_test", { account: { kind: "hub" }, trial: { sealed: sealed("sk-good"), endpoint } })).toEqual({ kind: "claude_account_tested", ok: true });
    expect(existsSync(join(nodeHome, "claude-accounts", "hub.json"))).toBe(false);
    // An endpoint that doesn't answer says nothing of the key: no refusal.
    const gone = Bun.serve({ port: 0, fetch: () => new Response("") });
    const port = gone.port;
    gone.stop(true);
    const silent = await ok("claude_account_test", { account: { kind: "hub" }, trial: { sealed: sealed("sk-x"), endpoint: `http://127.0.0.1:${port}` } });
    expect(silent.ok).toBe(false);
    expect(silent.refused).toBeUndefined();
  } finally {
    api.stop(true);
  }
});

test("a key whose account has no credit fails its Test, though its endpoint lists models for it", async () => {
  // On 2026-12-09 the QA workspaces' key passed its Test while every lead turn on it failed on Anthropic's refusal.
  const credit = '{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}';
  const sent: { key: string | null; body: unknown }[] = [];
  const api = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const key = req.headers.get("x-api-key");
      if (new URL(req.url).pathname === "/v1/models") return Response.json({ data: [{ id: "claude-haiku-4-5" }] });
      sent.push({ key, body: await req.json() });
      if (key === "sk-broke") return new Response(credit, { status: 400 });
      // A gateway without the model says nothing new of a key it listed models for.
      if (key === "sk-gateway") return new Response('{"type":"error","error":{"type":"not_found_error","message":"model: claude-haiku-4-5"}}', { status: 404 });
      return Response.json({ type: "message", content: [{ type: "text", text: "OK" }] });
    },
  });
  try {
    const endpoint = `http://127.0.0.1:${api.port}`;
    const broke = await ok("claude_account_test", { account: { kind: "hub" }, trial: { sealed: sealed("sk-broke"), endpoint } });
    expect(broke).toMatchObject({ kind: "claude_account_tested", ok: false });
    // No refusal of the key itself: it is saved, and its Test says why nothing runs on it.
    expect(broke.refused).toBeUndefined();
    expect(broke.error).toContain("credit balance is too low");
    expect(broke.error).not.toContain("sk-broke");
    expect(plainRefusal(broke.error)).toBe(KEY_NO_CREDIT);
    expect(await ok("claude_account_test", { account: { kind: "hub" }, trial: { sealed: sealed("sk-good"), endpoint } })).toEqual({ kind: "claude_account_tested", ok: true });
    expect(await ok("claude_account_test", { account: { kind: "hub" }, trial: { sealed: sealed("sk-gateway"), endpoint } })).toEqual({ kind: "claude_account_tested", ok: true });
    // One message of one token on Haiku, each.
    expect(sent.map((s) => s.key)).toEqual(["sk-broke", "sk-good", "sk-gateway"]);
    expect(sent[0]!.body).toMatchObject({ model: "claude-haiku-4-5", max_tokens: 1 });
  } finally {
    api.stop(true);
  }
});

test("claude's own words for a key with no credit or a refused subscription token read plainly", () => {
  expect(plainRefusal("Credit balance is too low")).toBe(KEY_NO_CREDIT);
  expect(plainRefusal("Invalid API key · Fix external API key")).not.toBe(KEY_NO_CREDIT);
  expect(plainRefusal("https://api.anthropic.com refused it (HTTP 401): authentication_error", "person")).toBe(`${TOKEN_REFUSED} ${TOKEN_REFUSED_FIX}`);
  expect(plainRefusal("Invalid token ***CLAUDE_CODE_OAUTH_TOKEN***", "person")).toBe(`${TOKEN_REFUSED} ${TOKEN_REFUSED_FIX}`);
});

test("a subscription token is tried before it is saved: bearer + oauth beta, refused on 401, kept nowhere", async () => {
  const seen: Array<{ method: string; path: string; auth: string | null; beta: string | null; apiKey: string | null }> = [];
  const api = Bun.serve({
    port: 0,
    fetch: (req) => {
      seen.push({
        method: req.method,
        path: new URL(req.url).pathname,
        auth: req.headers.get("authorization"),
        beta: req.headers.get("anthropic-beta"),
        apiKey: req.headers.get("x-api-key"),
      });
      return req.headers.get("authorization") === "Bearer sk-ant-oat01-good"
        ? Response.json({ data: [{ id: "claude-haiku" }] })
        : new Response('{"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired"}}', { status: 401 });
    },
  });
  try {
    const endpoint = `http://127.0.0.1:${api.port}`;
    const dave = { kind: "person", personId: "p_dddddddd" };
    const bad = await ok("claude_account_test", { account: dave, trial: { sealed: sealed("sk-ant-oat01-bad"), endpoint } });
    expect(bad).toMatchObject({ kind: "claude_account_tested", ok: false, refused: true });
    expect(bad.error).toContain("HTTP 401");
    expect(bad.error).not.toContain("sk-ant-oat01-bad");
    expect(await ok("claude_account_test", { account: dave, trial: { sealed: sealed("sk-ant-oat01-good"), endpoint } })).toEqual({ kind: "claude_account_tested", ok: true });
    expect(existsSync(join(nodeHome, "claude-accounts", "p_dddddddd.json"))).toBe(false);
    expect(seen).toEqual([
      { method: "GET", path: "/v1/models", auth: "Bearer sk-ant-oat01-bad", beta: "oauth-2025-04-20", apiKey: null },
      { method: "GET", path: "/v1/models", auth: "Bearer sk-ant-oat01-good", beta: "oauth-2025-04-20", apiKey: null },
    ]);
  } finally {
    api.stop(true);
  }
});

test("an OpenAI key whose account has no credit fails its Test, though OpenAI lists models for it", async () => {
  const quota = '{"error":{"message":"You exceeded your current quota, please check your plan and billing details.","type":"insufficient_quota","code":"insufficient_quota"}}';
  let calls = 0;
  const api = Bun.serve({
    port: 0,
    fetch: (req) => {
      if (new URL(req.url).pathname === "/models") return Response.json({ data: [{ id: "gpt-5" }] });
      calls++;
      return req.headers.get("authorization") === "Bearer sk-oa-broke" ? new Response(quota, { status: 429 }) : Response.json({ data: [{ embedding: [0] }] });
    },
  });
  const dir = tempHome();
  try {
    const endpoint = `http://127.0.0.1:${api.port}`;
    applyOpenaiKey(dir.dir, { sealed: sealed("sk-oa-broke"), endpoint }, boxKey);
    await expect(tryOpenaiKey(dir.dir)).rejects.toThrow(OPENAI_NO_CREDIT);
    applyOpenaiKey(dir.dir, { sealed: sealed("sk-oa-good"), endpoint }, boxKey);
    await tryOpenaiKey(dir.dir);
    expect(calls).toBe(2);
  } finally {
    api.stop(true);
    dir.done();
  }
});

test("an OpenAI key's Test makes one short Responses request, and says a spending limit or an unknown key in plain words", async () => {
  const limit = '{"error":{"message":"You have exceeded the spending limit set for this API key.","type":"insufficient_quota","code":"api_key_spend_limit_exceeded"}}';
  const seen: { path: string; model?: string; max?: number }[] = [];
  const api = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      const auth = req.headers.get("authorization");
      if (path === "/models") {
        seen.push({ path });
        return auth === "Bearer sk-oa-gone" ? new Response('{"error":{"message":"Incorrect API key provided"}}', { status: 401 }) : Response.json({ data: [{ id: "gpt-6" }, { id: "gpt-4o-mini" }, { id: "o9" }] });
      }
      const body = (await req.json()) as { model: string; max_output_tokens: number };
      seen.push({ path, model: body.model, max: body.max_output_tokens });
      if (auth === "Bearer sk-oa-limit") return new Response(limit, { status: 429 });
      // A model the endpoint doesn't run says nothing of the key: the Test passes.
      if (auth === "Bearer sk-oa-gateway") return new Response('{"error":{"message":"model not found"}}', { status: 404 });
      return Response.json({ choices: [{ message: { content: "O" } }] });
    },
  });
  const dir = tempHome();
  try {
    const endpoint = `http://127.0.0.1:${api.port}`;
    applyOpenaiKey(dir.dir, { sealed: sealed("sk-oa-limit"), endpoint }, boxKey);
    await expect(tryOpenaiKey(dir.dir)).rejects.toThrow(OPENAI_SPEND_LIMIT);
    applyOpenaiKey(dir.dir, { sealed: sealed("sk-oa-gone"), endpoint }, boxKey);
    await expect(tryOpenaiKey(dir.dir)).rejects.toThrow(OPENAI_KEY_UNKNOWN);
    applyOpenaiKey(dir.dir, { sealed: sealed("sk-oa-gateway"), endpoint }, boxKey);
    await tryOpenaiKey(dir.dir);
    applyOpenaiKey(dir.dir, { sealed: sealed("sk-oa-good"), endpoint }, boxKey);
    await tryOpenaiKey(dir.dir);
    expect(seen.filter((s) => s.path === "/responses")).toEqual([
      { path: "/responses", model: "gpt-4o-mini", max: 16 },
      { path: "/responses", model: "gpt-4o-mini", max: 16 },
      { path: "/responses", model: "gpt-4o-mini", max: 16 },
    ]);
  } finally {
    api.stop(true);
    dir.done();
  }
});

test("an OpenAI key's Test replies on the cheapest model the key lists", () => {
  expect(tryModel('{"data":[{"id":"gpt-6"},{"id":"gpt-4.1-nano"},{"id":"gpt-4o-mini"}]}')).toBe("gpt-4.1-nano");
  expect(tryModel('{"data":[{"id":"gpt-6"},{"id":"gpt-6-mini"}]}')).toBe("gpt-6-mini");
  expect(tryModel('{"data":[{"id":"o9"},{"id":"gpt-6"}]}')).toBe("gpt-6");
  expect(tryModel("not json")).toBe("gpt-4.1-nano");
});


test("the OpenAI key's network endpoint is validated on save and use; removal clears both", async () => {
  const dir = tempHome();
  try {
    const bad = "http://public.example/v1";
    const privateBase = "http://100.64.1.7:8080/v1";
    const key = "sk-oa-ephemeral";
    applyOpenaiKey(dir.dir, { sealed: sealed(key), endpoint: privateBase }, boxKey);
    expect(() => applyOpenaiKey(dir.dir, { endpoint: bad }, boxKey)).toThrow("own network");
    expect(openaiVars(dir.dir)).toEqual([["OPENAI_API_KEY", key], ["OPENAI_BASE_URL", privateBase]]);
    const urls: string[] = [];
    await tryOpenaiKey(dir.dir, async (url, init) => {
      urls.push(url);
      expect(init?.headers?.authorization).toBe(`Bearer ${key}`);
      expect(init?.redirect).toBe("error");
      return Response.json({ data: [{ id: "gpt-6.3-astra" }] });
    });
    expect(urls).toEqual([`${privateBase}/models`, `${privateBase}/responses`]);
    writeFileSync(join(dir.dir, "openai-key.json"), JSON.stringify({ value: key, endpoint: bad }));
    expect(() => openaiVars(dir.dir)).toThrow("own network");
    applyOpenaiKey(dir.dir, undefined, boxKey);
    expect(openaiVars(dir.dir)).toEqual([]);
  } finally {
    dir.done();
  }
});
