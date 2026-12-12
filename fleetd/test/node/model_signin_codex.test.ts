// Existing sign-ins stay with the workspace, never with a particular Codex process. All grants,
// including the one used by the real app-server below, are synthetic; no OpenAI calls.
import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resealTo } from "../../src/node/actions/accounts.ts";
import { applySignin, modelSignin, personDir, renewSignin, resealSignin, signinOf } from "../../src/node/actions/model_signin.ts";
import { loadOrCreateBoxKey } from "../../src/node/identity.ts";
import { callbackOf, ChatgptGrantError, chatgptTokens, finishChatgptLogin, planOf } from "../../src/node/runner/codex_auth.ts";
import { fingerprintOf } from "../../src/node/secrets/files.ts";

const root = mkdtempSync(join(tmpdir(), "model-signin-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const person = "p_aaaaaaaa";
const day = 86_400_000;
const expires = Math.floor((Date.now() + 10 * day) / 1000) * 1000;
const token = (n: number, account = "acct-1") => {
  const claims = { n, exp: expires / 1000, email: "person@example.test", "https://api.openai.com/auth": { chatgpt_plan_type: "plus", chatgpt_account_id: account, chatgpt_user_id: "user-1" } };
  return `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.e30`;
};
const grant = (n: number, account?: string) => ({ access_token: token(n, account), refresh_token: `synthetic-refresh-${n}`, id_token: token(n, account) });
const signin = (n: number, ends = Date.now() + day, account = "acct-1") => JSON.stringify({ version: 1, ...grant(n, account), expires_at_ms: ends, account_id: account });
const node = (name: string, initial?: string) => {
  const home = join(root, name);
  const dir = personDir(home, "openai", person);
  const file = join(dir, "chatgpt-auth.json");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (initial) writeFileSync(file, initial, { mode: 0o600 });
  return { home, file, dir, box: loadOrCreateBoxKey(home), held: () => readFileSync(file, "utf8") };
};

test("a fresh ChatGPT sign-in binds the pasted callback to this person's workspace and PKCE attempt", async () => {
  const existing = signin(0, 1);
  const a = node("first", existing);
  const b = node("second");
  const start = async (home: string) => new URL((await modelSignin(home, {}, "openai", person, undefined)).loginUrl!);
  const url = await start(a.home);
  const other = await start(b.home);
  expect(url.origin + url.pathname).toBe("https://auth.openai.com/oauth/authorize");
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  expect(url.searchParams.get("state")).not.toBe(other.searchParams.get("state"));
  expect(a.held()).toBe(existing);
  const callback = `${url.searchParams.get("redirect_uri")}?code=ok&state=${url.searchParams.get("state")}`;
  expect(callbackOf(callback.replace("127.0.0.1", "evil.example"))).toBeUndefined();
  expect(callbackOf(`${callback}&code=wrong`)).toBeUndefined();
  let requests = 0;
  await expect(modelSignin(b.home, {}, "openai", person, callback, async () => { requests++; return Response.json({}); })).rejects.toThrow("another ChatGPT sign-in");
  expect(requests).toBe(0);
  let form!: URLSearchParams;
  const out = await modelSignin(a.home, {}, "openai", person, callback, async (endpoint, init) => {
    requests++;
    form = new URLSearchParams(init?.body);
    expect(endpoint).toBe("https://auth.openai.com/oauth/token");
    expect(init?.redirect).toBe("error");
    return Response.json(grant(1));
  });
  expect(out).toEqual({ signedIn: "ChatGPT Plus", fingerprint: fingerprintOf(grant(1).refresh_token) });
  expect(form.get("code")).toBe("ok");
  expect(form.get("redirect_uri")).toBe("http://127.0.0.1:1455/auth/callback");
  expect(form.get("client_id")).toBe(url.searchParams.get("client_id"));
  expect(url.searchParams.get("code_challenge")).toBe(createHash("sha256").update(form.get("code_verifier")!).digest("base64url"));
  expect(requests).toBe(1);
  expect(statSync(a.file).mode & 0o777).toBe(0o600);
  expect(readdirSync(a.dir)).toEqual(["chatgpt-auth.json"]);
  expect(chatgptTokens(a.held())).toEqual({ accessToken: token(1), chatgptAccountId: "acct-1", chatgptPlanType: "plus" });
  expect(() => chatgptTokens(a.held(), "another-account")).toThrow("changed");
  expect(() => chatgptTokens(existing)).toThrow("expired");
  expect(planOf("bad")).toBe("ChatGPT");
});

test("a pending localhost login keeps its redirect URI; provider errors expose only safe classification", async () => {
  const attempt = { state: "original", verifier: "synthetic-verifier" };
  const redirect = "http://localhost:1455/auth/callback";
  const callback = `${redirect}?code=synthetic-code&state=original`;
  for (const [status, error, invalidGrant] of [[400, "invalid_grant", true], [401, { code: "invalid_grant" }, true], [403, "access_denied", false]] as const) {
    const sent: (string | null)[] = [];
    const failure = await finishChatgptLogin(attempt, callback, async (_url, init) => {
      sent.push(new URLSearchParams(init.body).get("redirect_uri"));
      return Response.json({ error, error_description: init.body }, { status });
    }).catch((e: unknown) => e);
    expect(sent).toEqual([redirect]);
    expect(failure).toBeInstanceOf(ChatgptGrantError);
    expect(failure).toMatchObject({ status, invalidGrant });
    expect(`${String(failure)} ${JSON.stringify(failure)}`).not.toContain("synthetic-");
  }
});

test("concurrent renewals spend one grant; an offline holder takes the new copy but never rolls back", async () => {
  const old = signin(2, 1);
  const a = node("away", old);
  const b = node("holder", old);
  const asks: unknown[] = [];
  const renew = () => renewSignin(b.home, {}, "openai", person, true, async (url, init) => {
    asks.push([url, init?.redirect, JSON.parse(init!.body!)]);
    return Response.json({ ...grant(3), id_token: "x".repeat(5000) });
  });
  expect(await renewSignin(a.home, {}, "openai", person, false)).toEqual({ fingerprint: fingerprintOf(grant(2).refresh_token), expiresAtMs: 1 });
  const results = await Promise.all([renew(), renew(), renew()]);
  const fingerprint = fingerprintOf(grant(3).refresh_token);
  for (const result of results) expect(result).toEqual({ fingerprint, expiresAtMs: expires, renewed: true });
  expect(asks).toEqual([["https://auth.openai.com/oauth/token", "error", expect.objectContaining({ grant_type: "refresh_token", refresh_token: grant(2).refresh_token })]]);
  expect(readdirSync(join(b.home, "model-accounts", "openai"))).toEqual([person]);
  expect(applySignin(a.home, "openai", person, resealSignin(b.home, "openai", person, a.box.publicKey()), a.box)).toBe(fingerprint);
  expect(applySignin(a.home, "openai", person, resealTo(old, a.box.publicKey(), "old"), a.box)).toBe(fingerprint);
  expect(chatgptTokens(a.held()).accessToken).toBe(token(3));
  const other = signin(4, Date.now() + day, "acct-2");
  expect(applySignin(a.home, "openai", person, resealTo(other, a.box.publicKey(), "new"), a.box)).toBe(fingerprintOf(grant(4).refresh_token));
  expect(chatgptTokens(a.held()).chatgptAccountId).toBe("acct-2");
});

test("logout or a new sign-in during renewal wins, and provider refusals never echo secrets", async () => {
  const prior = signin(5);
  const c = node("removed", prior);
  const renew = (reply: () => Promise<Response>) => renewSignin(c.home, {}, "openai", person, true, reply);
  await expect(renew(async () => new Response(prior, { status: 401 }))).rejects.toThrow(/^ChatGPT refused the renewal \(HTTP 401\). Sign in again in Settings › AI\.$/);
  await expect(renew(async () => Response.json(grant(6, "wrong")))).rejects.toThrow("another account");
  expect(c.held()).toBe(prior);
  const changed = renew(async () => Response.json(grant(7)));
  const newer = signin(8, expires);
  applySignin(c.home, "openai", person, resealTo(newer, c.box.publicKey(), "new"), c.box);
  expect((await changed).fingerprint).toBe(fingerprintOf(grant(8).refresh_token));
  expect(c.held()).toBe(newer);
  const running = renew(async () => Response.json(grant(9)));
  applySignin(c.home, "openai", person, undefined, undefined);
  expect(await running).toEqual({});
  expect(signinOf(c.home, "openai", person)).toBeUndefined();
  await expect(renewSignin(c.home, {}, "google", person, true)).rejects.toThrow("only a ChatGPT sign-in");
});

// No install or user configuration. Run only on a machine with the tested CLI.
const binary = process.env.FLEETD_CODEX_BIN;
const env = { HOME: root, CODEX_HOME: root, PATH: "/usr/bin:/bin" };
const available = binary && Bun.spawnSync([binary, "--version"], { env, cwd: root }).stdout.toString().trim() === "codex-cli 0.177.1";

test.skipIf(!available)("real Codex retries a 401 with the workspace's new access token, without persisting credentials", async () => {
  const holder = node("live", signin(10));
  const home = mkdtempSync(join(root, "codex-"));
  const sent: string[] = [];
  let renewals = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/codex/responses") return new Response("{}", { status: 404 });
      sent.push(req.headers.get("authorization") ?? "");
      if (sent.length === 1) {
        await renewSignin(holder.home, {}, "openai", person, true, async () => { renewals++; return Response.json(grant(11)); });
        return new Response("{}", { status: 401 });
      }
      return new Response('data: {"type":"response.completed","response":{"id":"resp_1"}}\n\n', { headers: { "content-type": "text/event-stream" } });
    },
  });
  const url = `http://127.0.0.1:${server.port}`;
  writeFileSync(join(home, "config.toml"), `chatgpt_base_url="${url}"
openai_base_url="${url}/codex"
model_provider="test"
[model_providers.test]
name="test"
base_url="${url}/codex"
wire_api="responses"
requires_openai_auth=true
supports_websockets=false
[analytics]
enabled=false
[features]
apps=false
multi_agent=false
`);
  const proc = Bun.spawn([binary!, "app-server"], {
    cwd: home, env: { ...env, HOME: home, CODEX_HOME: home, HTTP_PROXY: url, HTTPS_PROXY: url, NO_PROXY: "127.0.0.1" },
    stdin: "pipe", stdout: "pipe", stderr: "ignore", timeout: 15_000,
  });
  try {
    const send = (msg: object) => { proc.stdin.write(JSON.stringify(msg) + "\n"); proc.stdin.flush(); };
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "fleetd", version: "1" }, capabilities: { experimentalApi: true } } });
    let completed = false;
    let pending = "";
    const decoder = new TextDecoder();
    for await (const chunk of proc.stdout) {
      const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
      pending = lines.pop()!;
      for (const line of lines) {
        const msg = JSON.parse(line);
        if (msg.error) throw new Error(`Codex request ${msg.id} failed (${msg.error.code})`);
        if (msg.method === "account/chatgptAuthTokens/refresh") {
          expect(msg.params.previousAccountId).toBe("acct-1");
          send({ id: msg.id, result: chatgptTokens(holder.held(), msg.params.previousAccountId) });
        } else if (msg.method === "turn/completed") {
          completed = msg.params.turn.status === "completed";
          break;
        } else if (msg.id === 1) {
          send({ method: "initialized" });
          send({ id: 2, method: "account/login/start", params: { type: "chatgptAuthTokens", ...chatgptTokens(holder.held()) } });
        } else if (msg.id === 2) {
          send({ id: 3, method: "thread/start", params: { model: "gpt-6.3-astra", ephemeral: true, cwd: home } });
        } else if (msg.id === 3) {
          send({ id: 4, method: "turn/start", params: { threadId: msg.result.thread.id, effort: "high", input: [{ type: "text", text: "OK" }] } });
        }
      }
      if (completed) break;
    }
    expect(completed).toBe(true);
    expect(sent).toEqual([`Bearer ${token(10)}`, `Bearer ${token(11)}`]);
    expect(renewals).toBe(1);
    expect(existsSync(join(home, "auth.json"))).toBe(false);
  } finally {
    proc.kill();
    await proc.exited;
    server.stop(true);
  }
}, 20_000);
