// The Claude accounts sessions run on: the hub's API key and endpoint,
// and each person's subscription token, one file each in `<node home>/claude-accounts/<hub | person id>.json`, as the
// Rust node writes them. A secret is opened with the node's box key, files are written atomically at mode 0600 in
// 0700 directories, and errors name an account, never show a value.
//
// A session launched on an account reads it at each start of its claude (`envFor`): its variables replace every
// credential and gateway of the machine's own setup (ACCOUNT_CLEARS), and its value is masked in all the session's
// reports. One whose account is gone fails to start rather than fall back to the machine's login.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AiCompany, ClaudeAccount } from "../../shared/contracts.ts";
import { seal } from "../../shared/sealed_box.ts";
import type { ApiModel, ClaudeSecretSet } from "../../shared/sessions.ts";
import type { NodeBoxKey } from "../identity.ts";
import { Masker } from "../mask.ts";
import { endpointProblem, tlsMismatch } from "../../shared/model_endpoint.ts";
import { ENDPOINT_ENV as GEMINI_ENDPOINT_ENV, KEY_ENV as GEMINI_KEY_ENV } from "../runner/antigravity_spec.ts";
import { DEFAULT_ENDPOINT as XAI_API, KEY_ENV as XAI_KEY_ENV } from "../runner/grok_spec.ts";
import { DEFAULT_ENDPOINT as OPENAI_API, ENDPOINT_ENV as OPENAI_ENDPOINT_ENV, KEY_ENV as OPENAI_KEY_ENV } from "../runner/codex_auth.ts";
import { AUTO_MEMORY_OFF_ENV, AUTO_MEMORY_OFF_SETTINGS, FLEETD_ENV_SOURCE } from "../runner/claude.ts";
import type { Fetcher } from "../sandbox/tailnet_fetch.ts";
import type { Vars } from "../secrets/env.ts";
import { fingerprintOf, inOrder, writeKept } from "../secrets/files.ts";
import { accountFromKey, accountKey } from "../../shared/account_key.ts";
import type { Env } from "../util.ts";
import { hasControl, ioWhy, openB64, readIfThere, utf8 } from "./refusal.ts";

const DIR = "claude-accounts";
/** A key or token is one line; anything longer is no credential. */
const VALUE_MAX_KIB = 4;

export const OAUTH_TOKEN_ENV = "CLAUDE_CODE_OAUTH_TOKEN";
export const API_KEY_ENV = "ANTHROPIC_API_KEY";
export const BASE_URL_ENV = "ANTHROPIC_BASE_URL";
/** What a session on an account never keeps from the machine's own setup: another credential or gateway would
 * outrank or redirect the account's. */
export const ACCOUNT_CLEARS = [OAUTH_TOKEN_ENV, API_KEY_ENV, BASE_URL_ENV, "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"];

type AccountFile = { value: string; endpoint?: string };

/** `hub`, a person's id for their first account, or the full id of another of theirs (`<person id>.<32 hex>`). */
export { accountKey };
const path = (home: string, account: ClaudeAccount) => join(home, DIR, `${accountKey(account)}.json`);
/** "the hub's API key", "p_abcdefgh's subscription": what errors name. */
const shown = (account: ClaudeAccount) => (account.kind === "hub" ? "the workspace's API key" : `${account.personId}'s subscription`);
const accountVar = (account: ClaudeAccount) => (account.kind === "hub" ? API_KEY_ENV : OAUTH_TOKEN_ENV);

const read = (home: string, account: ClaudeAccount): AccountFile | undefined => readSecret(path(home, account), shown(account));

export function readSecret(file: string, what: string): AccountFile | undefined {
  let bytes: Buffer | undefined;
  try {
    bytes = readIfThere(() => readFileSync(file));
  } catch (error) {
    throw new Error(`cannot read ${what}: ${ioWhy(error)}`);
  }
  if (!bytes) return undefined;
  try {
    const file = JSON.parse(bytes.toString("utf8")) as AccountFile;
    if (typeof file.value !== "string") throw new Error();
    return file;
  } catch {
    throw new Error(`${what}'s file does not parse`);
  } finally {
    bytes.fill(0);
  }
}

/** Saves the account's secret (a new value, or a new endpoint for the one held), or forgets it with no `set`. The
 * fingerprint of the value held afterwards; none once forgotten. */
export async function applyAccount(home: string, account: ClaudeAccount, set: ClaudeSecretSet | undefined, boxKey: NodeBoxKey | undefined): Promise<string | undefined> {
  if (set?.endpoint !== undefined && account.kind !== "hub") throw new Error("only the workspace's API key takes an endpoint");
  return applySecret(path(home, account), shown(account), set, boxKey);
}

/** applyAccount for any one secret kept in its own file (`file`), named `what` in errors: the team's Gemini key too. Off
 * the event loop, a file's changes in the order they came: the workspace sends every one again at each link. */
export const applySecret = (file: string, what: string, set: ClaudeSecretSet | undefined, boxKey: NodeBoxKey | undefined): Promise<string | undefined> =>
  inOrder(`secret ${file}`, async () => {
    if (!set) {
      await rm(file, { force: true }).catch((error) => {
        throw new Error(`cannot remove ${what}: ${ioWhy(error)}`);
      });
      return undefined;
    }
    let value: string;
    if (set.sealed === undefined) {
      const held = readSecret(file, what);
      if (!held) throw new Error(`this machine holds no ${what}: seal it again`);
      value = held.value;
    } else value = opened(set.sealed, what, boxKey);
    return writeSecret(file, what, { value, ...(set.endpoint !== undefined ? { endpoint: set.endpoint } : {}) });
  });

/** A person's subscription made on this machine (Sign in with Claude, ./claude_signin.ts), kept as a sealed one is.
 * Its fingerprint. */
export const saveSubscription = async (home: string, key: string, token: string): Promise<string> => {
  const account = accountFromKey(key);
  if (account?.kind !== "person") throw new Error("Invalid subscription account.");
  const file = path(home, account);
  return inOrder(`secret ${file}`, () => writeSecret(file, shown(account), { value: token }));
};

/** Keeps a secret in its file; its fingerprint. */
export async function writeSecret(file: string, what: string, saved: AccountFile): Promise<string> {
  await writeKept(file, JSON.stringify(saved)).catch((error) => {
    throw new Error(`cannot write ${what}: ${ioWhy(error)}`);
  });
  return fingerprintOf(saved.value);
}

/** A secret sealed to this machine's box key, opened: one line (a ChatGPT sign-in with both JWTs can exceed the normal 4 KiB). */
export function opened(sealed: string, what: string, boxKey: NodeBoxKey | undefined, maxKiB = VALUE_MAX_KIB): string {
  if (!boxKey) throw new Error("this node takes no secrets: it has no box key");
  const plain = openB64(boxKey, sealed);
  if (!plain) throw new Error(`${what} was not sealed to this machine's current box key: seal it to its boxPubKey again`);
  const text = utf8(plain);
  plain.fill(0);
  if (text === undefined) throw new Error(`${what} is not UTF-8 text`);
  const value = text.trim();
  if (!value) throw new Error(`${what} is empty`);
  if (Buffer.byteLength(value) > maxKiB * 1024 || hasControl(value)) throw new Error(`${what} is not one line of at most ${maxKiB} KiB`);
  return value;
}

/** `value` (a secret this node holds) sealed to another machine's box key `to`; none when it holds none. */
export function resealTo(value: string | undefined, to: string, what: string): string | undefined {
  if (value === undefined) return undefined;
  const key = Buffer.from(to, "base64");
  if (key.length !== 32) throw new Error("the box key to seal to is not 32 bytes");
  const plain = Buffer.from(value);
  try {
    return Buffer.from(seal(key, plain)).toString("base64");
  } catch {
    throw new Error(`${what} could not be sealed`);
  } finally {
    plain.fill(0);
  }
}

/** The account's secret sealed to another machine's box key `to` (standard base64 of 32 bytes), for the hub's runner
 * to take with nobody pasting it again; none when this node holds no such secret. */
export const resealAccount = (home: string, account: ClaudeAccount, to: string): string | undefined => resealTo(read(home, account)?.value, to, shown(account));

/** The variables a claude on `account` gets, and its secret by the variable's name for masking. Throws when the node
 * doesn't hold the account: such a session must not start on the machine's own login instead. */
export function envFor(home: string, account: ClaudeAccount): { vars: Vars; secrets: Vars } {
  const file = read(home, account);
  if (!file) throw new Error(`this machine holds no ${shown(account)}: connect it again while the machine is online`);
  const name = accountVar(account);
  const vars: Vars = [[name, file.value]];
  if (account.kind === "hub" && file.endpoint !== undefined) vars.push([BASE_URL_ENV, file.endpoint]);
  return { vars, secrets: [[name, file.value]] };
}

/** The account's secret by its variable's name, for masking a session's reports: none once the node no longer holds
 * it. Throws only when its file can't be read. */
export function accountSecrets(home: string, account: ClaudeAccount): Vars {
  const file = read(home, account);
  return file ? [[accountVar(account), file.value]] : [];
}

/** The account to probe the runner on while the machine's own claude is logged out (claude_accounts.rs `held`): the
 * hub's API key, else a person's subscription (the first by id). What the hub sealed to this node is what its work
 * runs on. */
export function held(home: string): ClaudeAccount | undefined {
  if (existsSync(path(home, { kind: "hub" }))) return { kind: "hub" };
  let names: string[];
  try {
    names = readdirSync(join(home, DIR));
  } catch {
    return undefined;
  }
  const key = names
    .map((n) => n.replace(/\.json$/, ""))
    .filter((id) => accountFromKey(id)?.kind === "person")
    .sort()[0];
  if (key === undefined) return undefined;
  return accountFromKey(key);
}

/** `env` with the account's variables in place of every credential and gateway the machine's own setup set. */
export function putOn(env: Env, accountVars: Vars): void {
  for (const k of ACCOUNT_CLEARS) delete env[k];
  for (const [k, v] of accountVars) env[k] = v;
}

/** What claude talks to when an account names no endpoint. */
const ANTHROPIC_API = "https://api.anthropic.com";

/** The `env` a session's settings overlay (`--settings`, which claude ranks above the machine's own settings) sets
 * for an account whose variables are `accountVars`: its endpoint (Anthropic's API when it names none), and every other
 * credential and gateway of ACCOUNT_CLEARS emptied, so a machine's `~/.claude/settings.json` can't put its own back.
 * The account's key or token stays out of it: it reaches claude in the environment only, as before. */
export function accountSettingsEnv(accountVars: Vars): Env {
  const env: Env = {};
  for (const k of ACCOUNT_CLEARS) {
    if (k === BASE_URL_ENV) env[k] = accountVars.find(([n]) => n === k)?.[1] ?? ANTHROPIC_API;
    else if (!accountVars.some(([n]) => n === k)) env[k] = "";
  }
  return env;
}

/** The models the hub's API key offers: `GET /v1/models` at its endpoint, else at the Anthropic API. Throws why not,
 * with the key masked, when the node holds no key or the endpoint lists none (a gateway without the Models API). */
export async function hubModels(home: string, fetcher: Fetcher = fetch): Promise<ApiModel[]> {
  const file = read(home, { kind: "hub" });
  if (!file) throw new Error("this machine holds no workspace API key");
  const base = (file.endpoint ?? ANTHROPIC_API).replace(/\/+$/, "");
  const masker = new Masker([[API_KEY_ENV, file.value]]);
  let response: Response;
  try {
    response = await fetcher(`${base}/v1/models?limit=1000`, {
      headers: { "x-api-key": file.value, "anthropic-version": "2023-06-01" },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    throw new Error(masker.text(unanswered(`the Models API at ${base}`, base, error)));
  }
  if (!response.ok) throw new Error(`the Models API at ${base} answered ${response.status} ${response.statusText}`.trimEnd());
  let page: { data?: { id?: unknown; display_name?: unknown }[] };
  try {
    page = (await response.json()) as typeof page;
    if (!Array.isArray(page.data)) throw new Error("no data");
  } catch (error) {
    throw new Error(masker.text(`the Models API at ${base} sent no model list: ${(error as Error).message}`));
  }
  // Anthropic's own Models API lists only Messages models; a proxy's list may name anything, so it says nothing.
  const chat = base === ANTHROPIC_API ? ({ chat: true } as const) : {};
  const models = page.data!.flatMap((m) =>
    typeof m.id === "string" ? [{ id: m.id, ...(typeof m.display_name === "string" ? { displayName: m.display_name } : {}), ...chat }] : [],
  );
  if (!models.length) throw new Error(`the Models API at ${base} listed no models`);
  return models;
}

/**
 * Whether Gemini's list says `id` answers a chat turn: it takes `generateContent`, and its ID isn't one that only makes
 * speech, images or embeddings (those take `generateContent` too, but not a plain text turn).
 */
export function geminiChat(id: string, methods: unknown): boolean {
  return Array.isArray(methods) && methods.includes("generateContent") && !/\b(tts|image|audio|live|embedding)\b/u.test(id);
}

/** The models the workspace's Gemini key offers: paginated `GET /v1beta/models` at its endpoint, else Google's API. */
export async function geminiModels(home: string, fetcher: Fetcher = fetch): Promise<ApiModel[]> {
  const file = readSecret(join(home, GEMINI_FILE), GEMINI_SHOWN);
  if (!file) throw new Error("this machine holds no Gemini key");
  const base = (file.endpoint ?? GEMINI_API).replace(/\/+$/, "");
  const masker = new Masker([[GEMINI_KEY_ENV, file.value]]);
  const signal = AbortSignal.timeout(10_000);
  const models: ApiModel[] = [];
  let page: string | undefined;
  for (let i = 0; i < 10; i++) {
    const url = `${base}/v1beta/models?pageSize=1000${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`;
    let response: Response;
    try {
      response = await fetcher(url, { headers: { "x-goog-api-key": file.value }, signal });
    } catch (error) {
      throw new Error(masker.text(unanswered(`the Gemini Models API at ${base}`, base, error)));
    }
    if (!response.ok) throw new Error(`the Gemini Models API at ${base} answered ${response.status} ${response.statusText}`.trimEnd());
    let body: { models?: { name?: unknown; displayName?: unknown; supportedGenerationMethods?: unknown }[]; nextPageToken?: unknown };
    try {
      body = (await response.json()) as typeof body;
      if (!Array.isArray(body.models)) throw new Error("no models");
    } catch (error) {
      throw new Error(masker.text(`the Gemini Models API at ${base} sent no model list: ${(error as Error).message}`));
    }
    for (const m of body.models) {
      if (typeof m?.name !== "string") continue;
      const id = m.name.replace(/^models\//, "");
      if (id) models.push({ id, ...(typeof m.displayName === "string" ? { displayName: m.displayName } : {}), ...(geminiChat(id, m.supportedGenerationMethods) ? { chat: true as const } : {}) });
    }
    page = typeof body.nextPageToken === "string" && body.nextPageToken ? body.nextPageToken : undefined;
    if (!page) break;
  }
  if (!models.length) throw new Error(`the Gemini Models API at ${base} listed no models`);
  return models;
}

/** The models the workspace's OpenAI key offers: `GET /models` at its endpoint, else OpenAI's API. */
export async function openaiModels(home: string, fetcher: Fetcher = fetch): Promise<ApiModel[]> {
  return listModels(home, "openai", fetcher);
}

async function listModels(home: string, company: "xai" | "openai", fetcher: Fetcher): Promise<ApiModel[]> {
  const file = keyFileOf(home, company);
  const name = company === "xai" ? "xAI" : "OpenAI";
  if (!file) throw new Error(`this machine holds no ${name} key`);
  const base = file.endpoint;
  const masker = new Masker([[company === "xai" ? XAI_KEY_ENV : OPENAI_KEY_ENV, file.value]]);
  let response: Response;
  try {
    response = await fetcher(`${base}/models`, {
      headers: { authorization: `Bearer ${file.value}` },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    throw new Error(masker.text(unanswered(`the ${name} Models API at ${base}`, base, error)));
  }
  if (company === "xai" && [400, 401, 403].includes(response.status)) {
    throw new EndpointRefused("xAI rejected this key. Check it and try again.", response.status);
  }
  if (!response.ok) throw new Error(masker.text(`the ${name} Models API at ${base} answered ${response.status} ${response.statusText}`.trimEnd()));
  let page: { data?: { id?: unknown }[] };
  try {
    page = (await response.json()) as typeof page;
    if (!Array.isArray(page.data)) throw new Error("no data");
  } catch (error) {
    throw new Error(masker.text(`the ${name} Models API at ${base} sent no model list: ${(error as Error).message}`));
  }
  const models = page.data.flatMap((m) => (typeof m?.id === "string" && m.id ? [{ id: m.id }] : []));
  if (!models.length) throw new Error(`the ${name} Models API at ${base} listed no models`);
  return models;
}

/** The workspace's key for `provider` this node holds, with the endpoint saved with it; undefined for none. */
export function keyFileOf(home: string, provider: AiCompany): { value: string; endpoint: string } | undefined {
  if (provider === "google") {
    const file = readSecret(join(home, GEMINI_FILE), GEMINI_SHOWN);
    return file && { value: file.value, endpoint: (file.endpoint ?? GEMINI_API).replace(/\/+$/, "") };
  }
  if (provider === "xai") {
    const file = readSecret(join(home, XAI_FILE), XAI_SHOWN);
    checkEndpoint(file?.endpoint, "xAI");
    return file && { value: file.value, endpoint: (file.endpoint ?? XAI_API).replace(/\/+$/, "") };
  }
  if (provider === "openai") {
    const file = openaiFile(home);
    return file && { value: file.value, endpoint: (file.endpoint ?? OPENAI_API).replace(/\/+$/, "") };
  }
  const file = read(home, { kind: "hub" });
  return file && { value: file.value, endpoint: (file.endpoint ?? "https://api.anthropic.com").replace(/\/+$/, "") };
}

/** `claude -p` on one model for Add a model ID, on the machine's own login: an account's Test (`tryAccount`) on `model`. */
export async function tryModelCli(binary: string, env: Env, model: string): Promise<void> {
  const clean: Env = {};
  for (const [k, v] of Object.entries(env)) if (k !== FLEETD_ENV_SOURCE) clean[k] = v;
  clean[AUTO_MEMORY_OFF_ENV[0]] = AUTO_MEMORY_OFF_ENV[1];
  const args = TRY_ARGS.map((a, i) => (TRY_ARGS[i - 1] === "--model" ? model : a));
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn([binary, ...args, "--settings", AUTO_MEMORY_OFF_SETTINGS], { env: clean, cwd: tmpdir(), stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true });
  } catch (error) {
    throw new Error(`could not run claude: ${(error as Error).message}`);
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {}
  }, TRY_TIMEOUT_MS);
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  if (timedOut) throw new Error(`claude did not answer within ${TRY_TIMEOUT_MS / 1000}s`);
  tried(code === 0, stdout, stderr);
}

/** The models the workspace's key for `provider` lists at its endpoint. */
export function providerModels(home: string, provider: AiCompany = "claude", fetcher: Fetcher = fetch): Promise<ApiModel[]> {
  if (provider === "google") return geminiModels(home, fetcher);
  if (provider === "xai") return listModels(home, "xai", fetcher);
  if (provider === "openai") return openaiModels(home, fetcher);
  return hubModels(home, fetcher);
}

export const ENDPOINT_PROBE_MS = 5_000;

/** Why the hub's endpoint `base` doesn't answer at all within `ms`, by its host (or `tlsMismatch`'s plain words when an
 * https `base` speaks no TLS); none when it answers anything, even an error status. Sends no key: a Test says first whether the endpoint is there, before claude's own words about it. */
export async function endpointSilent(base: string, fetcher: Fetcher = fetch, ms = ENDPOINT_PROBE_MS): Promise<string | undefined> {
  let host = base;
  try {
    host = new URL(base).host || base;
  } catch {}
  try {
    const response = await fetcher(base, { signal: AbortSignal.timeout(ms), redirect: "manual" });
    await response.body?.cancel();
    return undefined;
  } catch (error) {
    const tls = tlsMismatch(base, error);
    if (tls !== undefined) return tls;
    const why = (error as Error).name === "TimeoutError" ? `no answer within ${ms / 1000}s` : (error as Error).message;
    return `the endpoint ${host} doesn't answer (${why})`;
  }
}

/** `claude -p` for an account's Test (runner/claude/conformance.rs): one short answer on the smallest model in one
 * turn, no MCP servers, the user settings sessions read. */
const TRY_ARGS = [
  "-p",
  "Reply with the word OK and nothing else.",
  "--model",
  "haiku",
  "--max-turns",
  "1",
  "--output-format",
  "json",
  "--strict-mcp-config",
  "--setting-sources",
  "user",
];
const TRY_TIMEOUT_MS = 90_000;

/** One tiny `claude -p` call with exactly `env`, the account's `accountVars` winning over the machine's settings as in
 * a session (`accountSettingsEnv`): proves the key or token in it works. Throws claude's own words when it doesn't; the
 * caller masks the secret in them. */
export async function tryAccount(binary: string, env: Env, accountVars: Vars): Promise<void> {
  const clean: Env = {};
  for (const [k, v] of Object.entries(env)) if (k !== FLEETD_ENV_SOURCE) clean[k] = v;
  clean[AUTO_MEMORY_OFF_ENV[0]] = AUTO_MEMORY_OFF_ENV[1];
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    const settings = { ...(JSON.parse(AUTO_MEMORY_OFF_SETTINGS) as Record<string, unknown>), env: accountSettingsEnv(accountVars) };
    proc = Bun.spawn([binary, ...TRY_ARGS, "--settings", JSON.stringify(settings)], { env: clean, cwd: tmpdir(), stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true });
  } catch (error) {
    throw new Error(`could not run claude: ${(error as Error).message}`);
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {}
  }, TRY_TIMEOUT_MS);
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  if (timedOut) throw new Error(`claude did not answer within ${TRY_TIMEOUT_MS / 1000}s`);
  tried(code === 0, stdout, stderr);
}

/** Why a call to `base` got no answer, as `who` "didn't answer", or in plain words when an https `base` speaks no TLS. */
export const unanswered = (who: string, base: string, error: unknown): string => {
  const said = error instanceof Error ? error.message : String(error);
  return tlsMismatch(base, error) ?? `${who} didn't answer: ${said}`;
};

/** An account's Test where no Claude Code runs (the hub's runner, whose agents' Claude Code is in their boxes): the
 * account's endpoint lists its models for the key or token, then a key (not a subscription's token) sends one message
 * of one token on Haiku (`tryMessage`), which a key with no credit left is refused. `env` holds the account's
 * variables; what fails says the endpoint's answer, never the value. */
export async function tryAccountApi(env: Env, fetcher: Fetcher = fetch): Promise<void> {
  const base = (env[BASE_URL_ENV] ?? "https://api.anthropic.com").replace(/\/+$/, "");
  const headers: Record<string, string> = { "anthropic-version": "2023-06-01" };
  if (env[API_KEY_ENV]) headers["x-api-key"] = env[API_KEY_ENV]!;
  else if (env[OAUTH_TOKEN_ENV]) {
    headers.authorization = `Bearer ${env[OAUTH_TOKEN_ENV]}`;
    headers["anthropic-beta"] = "oauth-2025-04-20";
  } else if (env.ANTHROPIC_AUTH_TOKEN) headers.authorization = `Bearer ${env.ANTHROPIC_AUTH_TOKEN}`;
  else throw new Error("the account holds no key or token");
  let response: Response;
  try {
    response = await fetcher(`${base}/v1/models?limit=1`, { headers, signal: AbortSignal.timeout(TRY_TIMEOUT_MS) });
  } catch (error) {
    throw new Error(unanswered(base, base, error));
  }
  const body = (await response.text()).slice(0, 300);
  if (!response.ok) throw new EndpointRefused(`${base} refused it (HTTP ${response.status}): ${body}`, response.status);
  // A subscription's token has no credit of its own, and a message on it spends its plan's usage: the list says enough.
  if (headers["anthropic-beta"] === undefined) await tryMessage(base, headers, fetcher);
}

/** The model of a Test's one message: Anthropic's cheapest. */
export const TRY_MESSAGE_MODEL = "claude-haiku-4-5";

/**
 * One message of one token out on the key, after its model list answered: the list answers for a key whose account
 * has no credit left, a message is refused (Anthropic's 400 "Your credit balance is too low"). On 2026-12-09 the QA
 * workspaces' key passed its Test ("Worked") while every lead turn on it failed in a second on that refusal. Only that
 * refusal fails the Test: any other answer (a gateway without the model, or no messages route) says nothing new of a
 * key its endpoint already listed models for.
 */
async function tryMessage(base: string, headers: Record<string, string>, fetcher: Fetcher): Promise<void> {
  let response: Response;
  try {
    response = await fetcher(`${base}/v1/messages`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ model: TRY_MESSAGE_MODEL, max_tokens: 1, messages: [{ role: "user", content: "OK" }] }),
      signal: AbortSignal.timeout(TRY_TIMEOUT_MS),
    });
  } catch {
    return;
  }
  if (response.ok) return;
  const body = (await response.text()).slice(0, 300);
  if (CREDIT_REFUSED.test(body)) throw new EndpointRefused(`${base} refused a message on it (HTTP ${response.status}): ${body}`, response.status);
}

/** Anthropic's words for a key whose account has no prepaid credit left. */
const CREDIT_REFUSED = /credit balance is too low/i;

/** tryAccountApi's endpoint answered, with an error: `status` says whether it refused the key itself (401, 403). */
export class EndpointRefused extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** What a Test's `claude -p --output-format json` said: it worked when it exited 0 with a result that is no error. */
export function tried(exitedOk: boolean, stdout: string, stderr: string): void {
  let answer: { is_error?: unknown; result?: unknown } | undefined;
  try {
    answer = JSON.parse(stdout) as typeof answer;
  } catch {}
  const isError = typeof answer?.is_error === "boolean" ? answer.is_error : true;
  if (exitedOk && !isError) return;
  const result = typeof answer?.result === "string" && answer.result.trim() ? answer.result : undefined;
  const said = [...(result ?? (stderr || stdout).trim())].slice(0, 500).join("");
  throw new Error(said || "claude failed and said nothing");
}

/** The team's Gemini API key, as the hub sealed it to this node (`gemini_key`): `<node home>/gemini-key.json`. Agents
 * on Google run on it when the workspace selects the workspace key. */
const GEMINI_FILE = "gemini-key.json";
const GEMINI_SHOWN = "the team's Gemini API key";

export const applyGeminiKey = (home: string, set: ClaudeSecretSet | undefined, boxKey: NodeBoxKey | undefined): Promise<string | undefined> =>
  applySecret(join(home, GEMINI_FILE), GEMINI_SHOWN, set, boxKey);

/** The team's Gemini key this node holds; undefined for none. */
export const geminiKey = (home: string): string | undefined => readSecret(join(home, GEMINI_FILE), GEMINI_SHOWN)?.value;

/** The team's Gemini key as a session's variables (`GEMINI_API_KEY`, and `GOOGLE_GEMINI_BASE_URL` with an endpoint); none
 * while this node holds none. */
export function geminiVars(home: string): Vars {
  const file = readSecret(join(home, GEMINI_FILE), GEMINI_SHOWN);
  if (!file) return [];
  return [[GEMINI_KEY_ENV, file.value], ...(file.endpoint !== undefined ? ([[GEMINI_ENDPOINT_ENV, file.endpoint]] as Vars) : [])];
}

/** Google's own Gemini API, where a key with no endpoint of its own goes. */
const GEMINI_API = "https://generativelanguage.googleapis.com";
/** Under the workspace's wait for the answer (link/node_port.ts). */
const GEMINI_TRY_MS = 20_000;

/**
 * Whether Google takes the team's Gemini key this node holds: one model list at its endpoint (Google's own unless the
 * key was saved with one), which costs nothing and runs no model. Throws in Google's words, the key never in them:
 * EndpointRefused when the endpoint answered with an error (400 for a key Google doesn't know, 401 or 403).
 */
export async function tryGeminiKey(home: string, fetcher: Fetcher = fetch): Promise<void> {
  const file = readSecret(join(home, GEMINI_FILE), GEMINI_SHOWN);
  if (!file) throw new Error("this machine holds no Gemini key: save it again while it is online");
  const base = (file.endpoint ?? GEMINI_API).replace(/\/+$/, "");
  const mask = (text: string) => text.split(file.value).join("…");
  let response: Response;
  try {
    response = await fetcher(`${base}/v1beta/models?pageSize=1`, { headers: { "x-goog-api-key": file.value }, signal: AbortSignal.timeout(GEMINI_TRY_MS) });
  } catch (error) {
    throw new Error(mask(unanswered(base, base, error)));
  }
  if (response.ok) return;
  const body = await response.text();
  let said: string | undefined;
  try {
    said = (JSON.parse(body) as { error?: { message?: unknown } }).error?.message as string | undefined;
  } catch {}
  throw new EndpointRefused(mask(`Google refused the key (HTTP ${response.status}): ${typeof said === "string" ? said : body.slice(0, 300)}`), response.status);
}

/** The workspace's OpenAI API key, as the hub sealed it to this node (`openai_key`): `<node home>/openai-key.json`, with
 * the endpoint its admins saved with it. Agents on OpenAI run on it when the workspace selects the workspace key. */
const OPENAI_FILE = "openai-key.json";
const OPENAI_SHOWN = "the workspace's OpenAI API key";

const XAI_FILE = "xai-key.json";
const XAI_SHOWN = "the workspace's xAI API key";

export async function applyXaiKey(home: string, set: ClaudeSecretSet | undefined, boxKey: NodeBoxKey | undefined): Promise<string | undefined> {
  checkEndpoint(set?.endpoint, "xAI");
  return applySecret(join(home, XAI_FILE), XAI_SHOWN, set, boxKey);
}

function checkEndpoint(endpoint?: string, name = "OpenAI") {
  const problem = endpoint === undefined ? undefined : endpointProblem(endpoint);
  if (problem) throw new Error(`The ${name} endpoint ${problem}.`);
}

function openaiFile(home: string) {
  const file = readSecret(join(home, OPENAI_FILE), OPENAI_SHOWN);
  checkEndpoint(file?.endpoint);
  return file;
}

export async function applyOpenaiKey(home: string, set: ClaudeSecretSet | undefined, boxKey: NodeBoxKey | undefined): Promise<string | undefined> {
  checkEndpoint(set?.endpoint);
  return applySecret(join(home, OPENAI_FILE), OPENAI_SHOWN, set, boxKey);
}

/** The workspace's OpenAI key this node holds; undefined for none. */
export const openaiKey = (home: string): string | undefined => readSecret(join(home, OPENAI_FILE), OPENAI_SHOWN)?.value;

/** The workspace's OpenAI key as a session's variables (`OPENAI_API_KEY`, and `OPENAI_BASE_URL` with an endpoint);
 * none while this node holds none. */
export function openaiVars(home: string): Vars {
  const file = openaiFile(home);
  if (!file) return [];
  return [[OPENAI_KEY_ENV, file.value], ...(file.endpoint !== undefined ? ([[OPENAI_ENDPOINT_ENV, file.endpoint]] as Vars) : [])];
}

/**
 * Whether OpenAI (or the endpoint saved with the key) takes the workspace's OpenAI key this node holds: its model list,
 * then one short reply on the cheapest model it lists (`tryReply`), which a key with no credit left, or past
 * its spending limit, is refused. Throws in plain words, the key never in them: EndpointRefused when the endpoint
 * answered with an error (401 for a key it doesn't know, 403; 429 with OPENAI_NO_CREDIT or OPENAI_SPEND_LIMIT). Gemini's
 * stays a model list: Google says no credit as it says a rate limit.
 */
export async function tryOpenaiKey(home: string, fetcher: Fetcher = fetch): Promise<void> {
  const file = openaiFile(home);
  if (!file) throw new Error("this machine holds no OpenAI key: save it again while it is online");
  const base = (file.endpoint ?? OPENAI_API).replace(/\/+$/, "");
  const mask = (text: string) => text.split(file.value).join("…");
  let response: Response;
  try {
    response = await fetcher(`${base}/models`, { headers: { authorization: `Bearer ${file.value}` }, redirect: "error", signal: AbortSignal.timeout(GEMINI_TRY_MS) });
  } catch (error) {
    throw new Error(mask(unanswered(base, base, error)));
  }
  const body = await response.text();
  if (response.ok) return tryReply(base, file.value, tryModel(body), fetcher);
  throw new EndpointRefused(mask(openaiRefusal(response.status, mask(body))), response.status);
}

/** What an OpenAI key's Test says of a key whose account has no credit left. */
export const OPENAI_NO_CREDIT =
  "OpenAI says this account is out of credit. Add credit in OpenAI's platform (Settings › Billing). Bots go on by themselves after that, or Test starts them at once.";
/** What it says of a key past the spending limit set on it or its project. */
export const OPENAI_SPEND_LIMIT =
  "OpenAI says this key has reached its spending limit. Raise the limit in OpenAI's platform (the key's project › Limits). Bots go on by themselves after that, or Test starts them at once.";
/** What it says of a key OpenAI doesn't know. */
export const OPENAI_KEY_UNKNOWN = "OpenAI doesn't take this key: it is wrong, expired or revoked. Copy it again from OpenAI's platform.";

const SPEND_LIMIT = /spend_limit|spending limit|budget/i;
const NO_CREDIT = /insufficient_quota|exceeded your current quota|billing_hard_limit|billing_not_active/i;

/** An OpenAI refusal of the key, in plain words: no credit, a spending limit, an unknown key, else OpenAI's own. */
function openaiRefusal(status: number, body: string): string {
  if (SPEND_LIMIT.test(body)) return OPENAI_SPEND_LIMIT;
  if (NO_CREDIT.test(body)) return OPENAI_NO_CREDIT;
  if (status === 401) return OPENAI_KEY_UNKNOWN;
  let said: unknown;
  try {
    said = (JSON.parse(body) as { error?: { message?: unknown } }).error?.message;
  } catch {}
  return `OpenAI refused the key (HTTP ${status}): ${typeof said === "string" ? said : body.slice(0, 300)}`;
}

/** Models a Test's one reply tries first, cheapest first; else any small one the key lists, else its first GPT. */
const TRY_MODELS = ["gpt-4.1-nano", "gpt-4o-mini", "gpt-4.1-mini"];

/** The model an OpenAI key's Test replies on, from the model list it answered with. */
export function tryModel(listBody: string): string {
  let ids: string[] = [];
  try {
    const data = (JSON.parse(listBody) as { data?: unknown }).data;
    if (Array.isArray(data)) ids = data.map((m) => (m as { id?: unknown }).id).filter((id): id is string => typeof id === "string");
  } catch {}
  return (
    TRY_MODELS.find((m) => ids.includes(m)) ??
    ids.find((id) => /^gpt-.*-(nano|mini)$/.test(id)) ??
    ids.find((id) => id.startsWith("gpt-")) ??
    TRY_MODELS[0]!
  );
}

/**
 * One short reply on the key, after its model list answered: the list answers for a key with no credit left or
 * past its spending limit, a billed call is refused. Only a refusal of the key or its account fails the Test (401, 403,
 * no credit, a limit): any other answer (an endpoint without this model, a rate limit) says nothing new of a key it
 * already listed models for.
 */
async function tryReply(base: string, key: string, model: string, fetcher: Fetcher): Promise<void> {
  let response: Response;
  try {
    response = await fetcher(`${base}/responses`, {
      method: "POST",
      redirect: "error",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ model, input: "OK", max_output_tokens: 16, store: false }),
      signal: AbortSignal.timeout(GEMINI_TRY_MS),
    });
  } catch {
    return;
  }
  if (response.ok) return;
  const body = await response.text();
  const mask = (text: string) => text.split(key).join("…");
  if (SPEND_LIMIT.test(body) || NO_CREDIT.test(body) || response.status === 401 || response.status === 403) {
    throw new EndpointRefused(mask(openaiRefusal(response.status, mask(body))), response.status);
  }
}
