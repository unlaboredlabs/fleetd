// Add a model ID's test call on a node (`model_test`): one tiny request on the workspace's key, refused in the
// provider's own words and never with the key in them.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testModel } from "../src/node/actions/model_test.ts";

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

test("a model ID the provider refuses says its words, never the key; one it serves passes; no key says what's missing", async () => {
  const home = mkdtempSync(join(tmpdir(), "model-test-"));
  homes.push(home);
  await expect(testModel(home, "openai", "gpt-7")).rejects.toThrow("testing a model ID needs the workspace's OpenAI key on a machine that's online");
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
