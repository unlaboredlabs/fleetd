// Add a model ID's test (Settings › AI, `model_test`): one tiny call on the model, so a person's typo or a model the
// provider doesn't serve them is refused before it is saved. On the workspace's key for its company when this machine
// holds one (one token out, through the key's endpoint); for Claude without one, `claude -p` on the machine's own login.
// What fails says the provider's own words, the key never in them.
import type { AiCompany } from "../../shared/contracts.ts";
import type { Fetcher } from "../sandbox/tailnet_fetch.ts";
import type { Env } from "../util.ts";
import { keyFileOf, tryModelCli } from "./accounts.ts";

const TEST_MS = 30_000;

const NAME: Record<string, string> = { claude: "Claude", google: "Google", openai: "OpenAI" };

/** What a provider said in an error's body: its `error.message` (all three say it so), else the body's start. */
export function providerWords(body: string): string {
  try {
    const said = (JSON.parse(body) as { error?: { message?: unknown } | unknown }).error;
    const message = typeof said === "object" && said !== null ? (said as { message?: unknown }).message : said;
    if (typeof message === "string" && message.trim() !== "") return message.trim().slice(0, 300);
  } catch {}
  return body.trim().slice(0, 300) || "no reason given";
}

/** The one request of a test on `model` with `key` at `base`, by company. */
function request(company: AiCompany, base: string, key: string, model: string): [string, { method: string; headers: Record<string, string>; body: string }] {
  const json = { "content-type": "application/json" };
  if (company === "google") {
    const id = model.replace(/^antigravity\//u, "");
    return [
      `${base}/v1beta/models/${encodeURIComponent(id)}:generateContent`,
      { method: "POST", headers: { ...json, "x-goog-api-key": key }, body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "OK" }] }], generationConfig: { maxOutputTokens: 1 } }) },
    ];
  }
  if (company === "openai") {
    const id = model.replace(/^openai\//u, "");
    return [
      `${base}/chat/completions`,
      { method: "POST", headers: { ...json, authorization: `Bearer ${key}` }, body: JSON.stringify({ model: id, max_completion_tokens: 16, messages: [{ role: "user", content: "OK" }] }) },
    ];
  }
  return [
    `${base}/v1/messages`,
    { method: "POST", headers: { ...json, "x-api-key": key, "anthropic-version": "2023-06-01" }, body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "OK" }] }) },
  ];
}

/**
 * One tiny call on `model` of `company`: throws in plain words when the provider refuses it or no way to call it is
 * here. `cli` runs Claude Code on the machine's own login when it holds no Claude key (none on the hub's runner).
 */
export async function testModel(
  home: string,
  company: AiCompany,
  model: string,
  cli?: { binary: string; env: Env },
  fetcher: Fetcher = fetch,
): Promise<void> {
  const key = keyFileOf(home, company);
  if (key === undefined) {
    if (company === "claude" && cli !== undefined) return tryModelCli(cli.binary, cli.env, model);
    throw new Error(`testing a model ID needs the workspace's ${NAME[company] ?? company} key on a machine that's online`);
  }
  const mask = (text: string) => text.split(key.value).join("…");
  const [url, init] = request(company, key.endpoint, key.value, model);
  let response: Response;
  try {
    response = await fetcher(url, { ...init, signal: AbortSignal.timeout(TEST_MS) });
  } catch (error) {
    throw new Error(mask(`${key.endpoint} didn't answer: ${(error as Error).message}`));
  }
  const body = await response.text();
  if (response.ok) return;
  throw new Error(mask(`${NAME[company] ?? company} refused it (HTTP ${response.status}): ${providerWords(body)}`));
}
