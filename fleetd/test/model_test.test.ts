// Add a model ID's test call on a node (`model_test`): one tiny request on the workspace's key, or on a person's ChatGPT
// sign-in, refused in the provider's own words and never with the key or the sign-in's token in them.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { personDir } from "../src/node/actions/model_signin.ts";
import { testModel } from "../src/node/actions/model_test.ts";
import { CODEX_RESPONSES_URL, signinTry } from "../src/node/runner/codex_auth.ts";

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
  expect(asked[0]!.url).toBe("https://proxy.test/v1/responses");
  expect(JSON.parse(asked[0]!.body)).toMatchObject({ model: "gpt-7", max_output_tokens: 16, store: false });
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

test("an OpenAI model ID tested on a person's ChatGPT sign-in: Codex Responses, its refusal in its words, never the token", async () => {
  const home = newHome();
  // The workspace's key is here too: the sign-in is what the hub asked for.
  writeFileSync(join(home, "openai-key.json"), JSON.stringify({ value: "sk-spent", endpoint: "https://api.openai.com/v1" }));
  await expect(testModel(home, "openai", "gpt-6.3-astra", undefined, fetch, PERSON)).rejects.toThrow(
    "this machine doesn't hold that ChatGPT sign-in any more: sign in with ChatGPT again in Settings › AI & models on desktop or web",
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
  expect(asked[0]!.headers).toMatchObject({ authorization: `Bearer ${JSON.parse(text).access_token}`, "chatgpt-account-id": "acct-1", originator: "fleetd" });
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

test("a provider echo of a long access token is masked before clipping the refusal", async () => {
  const access = `header.${"credential".repeat(60)}.signature`;
  const text = JSON.stringify({ ...JSON.parse(signin()), access_token: access });
  const message = await signinTry(text, "gpt-6.3-astra", async (_url, init) =>
    Response.json({ detail: `Rejected ${init.headers.authorization}` }, { status: 401 }),
  );
  expect(message).toBe("OpenAI refused it (HTTP 401): Rejected Bearer …");
});
