// Add a model ID's test call on a node (`model_test`): one tiny request on the workspace's key, or on a person's ChatGPT
// sign-in, refused in the provider's own words and never with the key or the sign-in's token in them.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { personDir } from "../src/node/actions/model_signin.ts";
import { testModel } from "../src/node/actions/model_test.ts";
import { fxBinary, version, versionOk } from "../src/node/runner/fx.ts";
import { CODEX_RESPONSES_URL, signinTry } from "../src/node/runner/fx_spec.ts";

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});
const newHome = () => {
  const home = mkdtempSync(join(tmpdir(), "model-test-"));
  homes.push(home);
  return home;
};

test("a model ID the provider refuses says its words, never the key; one it serves passes; no key says what's missing", async () => {
  const home = newHome();
  await expect(testModel(home, "openai", "gpt-7")).rejects.toThrow("testing an OpenAI model ID needs the workspace's OpenAI key on this machine, and it holds none");
  const key = "sk-test-0123456789";
  writeFileSync(join(home, "openai-key.json"), JSON.stringify({ value: key, endpoint: "https://proxy.test/v1/" }));
  const asked: { url: string; body: string }[] = [];
  const fetcher = (async (url: string, init: { body: string }) => {
    asked.push({ url, body: init.body });
    if (JSON.parse(init.body).model === "gpt-7") return new Response(JSON.stringify({ choices: [] }));
    return new Response(JSON.stringify({ error: { message: `The model gpt-9 does not exist for key ${key}` } }), { status: 404 });
  }) as unknown as typeof fetch;
  await testModel(home, "openai", "openai/gpt-7", undefined, fetcher);
  expect(asked[0]!.url).toBe("https://proxy.test/v1/chat/completions");
  expect(JSON.parse(asked[0]!.body)).toMatchObject({ model: "gpt-7", max_completion_tokens: 16 });
  const refused = testModel(home, "openai", "gpt-9", undefined, fetcher);
  await expect(refused).rejects.toThrow("OpenAI refused it (HTTP 404): The model gpt-9 does not exist for key …");
});

const PERSON = "p_aaaaaaaa";
/** An access token as OpenAI's are shaped: its middle names the ChatGPT account. */
const token = (exp: number) =>
  `x.${Buffer.from(JSON.stringify({ exp: Math.floor(exp / 1000), "https://api.openai.com/auth": { chatgpt_plan_type: "pro", chatgpt_account_id: "acct-1" } })).toString("base64url")}.y`;
const signin = (exp = Date.now() + 5 * 86_400_000) =>
  JSON.stringify({ version: 1, access_token: token(exp), refresh_token: "r0", id_token: token(exp), account_id: "acct-1", expires_at_ms: exp });
const keep = (home: string, text: string) => {
  const dir = personDir(home, "openai", PERSON);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "chatgpt-auth.json"), text, { mode: 0o600 });
  return dir;
};
/** ChatGPT's answer to a turn: its events, as a stream. */
const answered = () => {
  const done = { id: "resp_1", object: "response", status: "completed", output: [] };
  const event = (o: { type: string }) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
  return new Response(
    event({ type: "response.created", response: { ...done, status: "in_progress" } } as never) +
      event({ type: "response.output_text.delta", delta: "OK" } as never) +
      event({ type: "response.completed", response: done } as never),
    { headers: { "content-type": "text/event-stream" } },
  );
};

test("an OpenAI model ID tested on a person's ChatGPT sign-in: ChatGPT's turn as fx asks it, its refusal in its words, never the token", async () => {
  const home = newHome();
  // The workspace's key is here too: the sign-in is what the hub asked for.
  writeFileSync(join(home, "openai-key.json"), JSON.stringify({ value: "sk-spent", endpoint: "https://api.openai.com/v1" }));
  await expect(testModel(home, "openai", "gpt-6.3-astra", undefined, fetch, PERSON)).rejects.toThrow(
    "this machine doesn't hold that ChatGPT sign-in any more: sign in with ChatGPT again in Settings › AI",
  );
  const text = signin();
  keep(home, text);
  const asked: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  const fetcher = (async (url: string, init: { headers: Record<string, string>; body: string }) => {
    const body = JSON.parse(init.body) as { model: string };
    asked.push({ url, headers: init.headers, body });
    if (body.model === "gpt-6.3-astra") return answered();
    return Response.json({ detail: `The '${body.model}' model is not supported when using Codex with a ChatGPT account. ${init.headers.authorization}` }, { status: 400 });
  }) as unknown as typeof fetch;
  await testModel(home, "openai", "openai/gpt-6.3-astra", undefined, fetcher, PERSON);
  expect(asked[0]!.url).toBe(CODEX_RESPONSES_URL);
  expect(asked[0]!.headers).toMatchObject({ authorization: `Bearer ${JSON.parse(text).access_token}`, "chatgpt-account-id": "acct-1", originator: "fx" });
  expect(asked[0]!.body).toMatchObject({ model: "gpt-6.3-astra", store: false, stream: true });
  await expect(testModel(home, "openai", "gpt-astra-6.3", undefined, fetcher, PERSON)).rejects.toThrow(
    "OpenAI refused it (HTTP 400): The 'gpt-astra-6.3' model is not supported when using Codex with a ChatGPT account. Bearer …",
  );
  // A turn ChatGPT ends refused, and a sign-in whose access ended (never renewed here: only the workspace renews it).
  const failed = (async () =>
    new Response(`event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: { error: { message: "usage_limit_reached" } } })}\n\n`)) as unknown as typeof fetch;
  expect(await signinTry(text, "gpt-6.3-astra", failed)).toBe("OpenAI refused it: usage_limit_reached");
  expect(await signinTry(signin(Date.now() - 1), "gpt-6.3-astra", fetcher)).toMatch(/^the ChatGPT sign-in's access has ended/);
  expect(asked.length).toBe(2);
});

// fx on PATH or where fx installs, never a stand-in another test file named.
const real = process.env.FLEETD_FX_BIN ? undefined : [fxBinary()].find((b) => existsSync(b));
const runs = real !== undefined && versionOk((await version(real)) ?? "");

test.skipIf(!runs)("the test's turn on a ChatGPT sign-in is shaped as the real fx asks ChatGPT for one", async () => {
  const seen: { headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/codex/responses") return new Response("{}", { status: 404 });
      seen.push({ headers: Object.fromEntries(req.headers), body: (await req.json()) as Record<string, unknown> });
      return answered();
    },
  });
  try {
    const home = newHome();
    const dir = keep(home, signin());
    const at = `http://127.0.0.1:${server.port}`;
    const fx = Bun.spawn([real!, "ask", "--model", "gpt-6.3-astra", "OK"], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, FX_HOME: dir, FX_PROVIDER: "codex", FX_AUTO_UPGRADE: "0", FX_TEST_CHATGPT_TOKEN_URL: `${at}/oauth/token`, FX_TEST_CHATGPT_ORIGIN: at, FX_TEST_CHATGPT_ISSUER_URL: at, FX_TEST_OPENAI_CODEX_RESPONSES_URL: `${at}/codex/responses`, FX_TEST_OPENAI_CODEX_MODELS_URL: `${at}/codex/models` },
      cwd: home,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await fx.exited).toBe(0);
    // fx's shortest turn, the one that titles a conversation: the same headers and the same fields as ours.
    const fxTurn = seen.find((s) => s.body.tool_choice === "none")!;
    expect(await signinTry(signin(), "gpt-6.3-astra", fetch, `${at}/codex/responses`)).toBeUndefined();
    const ours = seen.at(-1)!;
    // What the transport adds by itself (Bun's fetch asks for compression) is no part of the request.
    const shape = (s: { headers: Record<string, string>; body: Record<string, unknown> }) => ({
      headers: Object.keys(s.headers).filter((h) => !["accept-encoding", "connection", "content-length", "host"].includes(h)).sort(),
      body: Object.keys(s.body).sort(),
      fixed: { ...s.body, model: undefined, input: undefined },
    });
    expect(shape(ours)).toEqual(shape(fxTurn));
    expect(ours.headers["user-agent"]).toBe(fxTurn.headers["user-agent"]!);
  } finally {
    server.stop(true);
  }
}, 60_000);
