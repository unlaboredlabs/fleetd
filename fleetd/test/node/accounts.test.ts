// Claude accounts, the hub's model list and 1Password tokens through the node's session calls: sealed to the node's
// box key, kept in the Rust node's files, tested against a stand-in claude, a stand-in Models API and a fake
// `@1password/sdk` (no real login, token or account anywhere), with every secret masked out of what comes back.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { HELPER, installDir, SDK_VERSION } from "../../src/node/actions/onepassword.ts";
import { endpointSilent, geminiVars, held, tried, tryGeminiKey } from "../../src/node/actions/accounts.ts";
import { loadOrCreateBoxKey } from "../../src/node/identity.ts";
import { useRunner } from "../../src/node/place/index.ts";
import { NodeTailnet, setNodeTailnet } from "../../src/node/sandbox/tailnet.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { fingerprintOf } from "../../src/node/secrets/files.ts";
import { tempHome } from "../helpers.ts";

const home = tempHome();
const nodeHome = join(home.dir, "node");
const boxKey = loadOrCreateBoxKey(nodeHome);
const sealed = (value: string) => Buffer.from(boxKey.seal(Buffer.from(value))).toString("base64");
const claude = join(home.dir, "claude");
let service: SessionService;
let calls = 0;
const call = (op: string, args: Record<string, unknown> = {}) => service.handle({ id: `c${++calls}`, call: { op, ...args } as never });
const ok = async (op: string, args: Record<string, unknown> = {}) => {
  const reply = await call(op, args);
  if (!("ok" in reply.result)) throw new Error(`${op}: ${JSON.stringify(reply.result)}`);
  return reply.result.ok as Record<string, any>;
};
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

test("the Gemini key's test lists Google's models with it, and says Google's refusal without the key", async () => {
  const dir = join(home.dir, "gemini-test");
  mkdirSync(dir, { recursive: true });
  await expect(tryGeminiKey(dir)).rejects.toThrow("holds no Gemini key");
  writeFileSync(join(dir, "gemini-key.json"), JSON.stringify({ value: "gem-secret" }), { mode: 0o600 });
  const asked: [string, Record<string, string>][] = [];
  const answer = (status: number, body: string) => (async (url: string, init?: RequestInit) => {
    asked.push([url, init?.headers as Record<string, string>]);
    return new Response(body, { status });
  }) as never;
  await tryGeminiKey(dir, answer(200, "{}"));
  expect(asked[0]).toEqual(["https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", { "x-goog-api-key": "gem-secret" }]);
  const refused = await tryGeminiKey(dir, answer(400, JSON.stringify({ error: { message: "API key not valid: gem-secret. Please pass a valid API key." } }))).catch((e: unknown) => e as Error & { status: number });
  expect(refused?.message).toBe("Google refused the key (HTTP 400): API key not valid: …. Please pass a valid API key.");
  expect(refused?.status).toBe(400);
  // A gateway of its own is asked instead.
  writeFileSync(join(dir, "gemini-key.json"), JSON.stringify({ value: "gem-secret", endpoint: "https://gw.devbox.example/" }), { mode: 0o600 });
  await tryGeminiKey(dir, answer(200, "{}"));
  expect(asked.at(-1)?.[0]).toBe("https://gw.devbox.example/v1beta/models?pageSize=1");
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

test("the workspace key's Test says plainly when its endpoint doesn't answer, by host, before claude runs", async () => {
  const gone = Bun.serve({ port: 0, fetch: () => new Response("") });
  const port = gone.port;
  gone.stop(true);
  await ok("claude_account_secret", { account: { kind: "hub" }, set: { sealed: sealed("sk-hub"), endpoint: `http://127.0.0.1:${port}/v1` } });
  try {
    const out = await ok("claude_account_test", { account: { kind: "hub" } });
    expect(out.ok).toBe(false);
    expect(out.error).toStartWith(`the endpoint 127.0.0.1:${port} doesn't answer (`);
    expect(out.error).toEndWith("): check that it runs and that this machine reaches it");
    expect(out.error).not.toContain("machine login leaked");
    expect(out.error).not.toContain("sk-hub");
    // One that answers anything, even 404, is there: the Test goes on to claude.
    const there = Bun.serve({ port: 0, fetch: () => new Response("no", { status: 404 }) });
    try {
      expect(await endpointSilent(`http://127.0.0.1:${there.port}/v1`)).toBeUndefined();
    } finally {
      there.stop(true);
    }
  } finally {
    await ok("claude_account_secret", { account: { kind: "hub" } });
  }
});

/** The hub's runner with the team's tailnet on (`suffix`), whose gateway `dial` stands in for the hub's; undone after. */
async function onRunner(dial: NodeTailnet["dial"] | undefined, fn: () => Promise<void>) {
  const t = new NodeTailnet("http://127.0.0.1:1", "devbox", { signTailnet: () => "sig" });
  if (dial) {
    t.set({ suffix: "tail1234.ts.net" });
    t.dial = dial;
  }
  useRunner(() => "boat");
  setNodeTailnet(t);
  try {
    await fn();
  } finally {
    useRunner(undefined);
    setNodeTailnet(undefined);
    await ok("claude_account_secret", { account: { kind: "hub" } });
  }
}

test("on the workspace's runner, a tailnet endpoint's Test goes through the team's gateway, its key with it", async () => {
  let key = null as string | null;
  const api = Bun.serve({
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname !== "/v1/models") return new Response("not here", { status: 404 });
      key = req.headers.get("x-api-key");
      return key === "sk-hub" ? Response.json({ data: [{ id: "claude-haiku-5-5" }] }) : new Response("no", { status: 401 });
    },
  });
  const dialed: string[] = [];
  try {
    // The runner's own network has no route to the tailnet: only the gateway's dial reaches the stand-in.
    await onRunner(
      async (host, port) => {
        dialed.push(`${host}:${port}`);
        return await new Promise((resolve, reject) => {
          const s = connect({ host: "127.0.0.1", port: api.port! });
          s.once("connect", () => resolve(s)).once("error", reject);
        });
      },
      async () => {
        await ok("claude_account_secret", { account: { kind: "hub" }, set: { sealed: sealed("sk-hub"), endpoint: "http://devbox.tail1234.ts.net:8317" } });
        expect(await ok("claude_account_test", { account: { kind: "hub" } })).toEqual({ kind: "claude_account_tested", ok: true });
        expect(dialed).toEqual(["devbox.tail1234.ts.net:8317", "devbox.tail1234.ts.net:8317"]);
        expect(key).toBe("sk-hub");
      },
    );
  } finally {
    api.stop(true);
  }
});

test("on the workspace's runner, an endpoint the Test doesn't reach says what to do", async () => {
  // Through the gateway: the tailnet's access rules.
  await onRunner(
    async () => {
      throw new Error("the gateway couldn't reach 100.101.102.103:8317");
    },
    async () => {
      await ok("claude_account_secret", { account: { kind: "hub" }, set: { sealed: sealed("sk-hub"), endpoint: "http://100.101.102.103:8317" } });
      const out = await ok("claude_account_test", { account: { kind: "hub" } });
      expect(out).toEqual({
        kind: "claude_account_tested",
        ok: false,
        error:
          "the endpoint 100.101.102.103:8317 doesn't answer (the gateway couldn't reach 100.101.102.103:8317): the team's tailnet doesn't reach it either. Check that the endpoint runs, and that the tailnet's access rules let the gateway device (fleetd) reach it",
      });
    },
  );
  // A loopback, with no Tailscale connected: never a hosted sandbox's.
  const gone = Bun.serve({ port: 0, fetch: () => new Response("") });
  const port = gone.port;
  gone.stop(true);
  await onRunner(undefined, async () => {
    await ok("claude_account_secret", { account: { kind: "hub" }, set: { sealed: sealed("sk-hub"), endpoint: `http://127.0.0.1:${port}` } });
    const out = await ok("claude_account_test", { account: { kind: "hub" } });
    expect(out.error).toStartWith(`the endpoint 127.0.0.1:${port} doesn't answer (`);
    expect(out.error).toEndWith(
      "): that is a machine's own loopback, which a hosted sandbox never reaches. Point the Claude account at the machine's tailnet address or name instead, and connect Tailscale in Connections",
    );
    expect(out.error).not.toContain("sk-hub");
  });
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
