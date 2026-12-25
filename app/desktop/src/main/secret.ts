// Secret requests and a project's secret environment variables: the value is sealed here, in main, to the sink machine's X25519 box key with libsodium's
// crypto_box_seal (the same construction as the node's crypto_box_seal_open and the old app's seal.rs), so the hub
// only relays ciphertext and the renderer never gets the plaintext back. It is never logged.
import { fromBase64, toBase64 } from "../shared/base64";
import { SECRET_MAX_BYTES, type EnvVarSet, type McpValueSet, type ToolInput } from "../shared/contracts";
import type { CallOutcome, HubError, SecretOutcome } from "../shared/hub";
import { proxyUrlProblem } from "../shared/browserAddress";
import { claudeTokenProblem } from "../shared/claudeToken";
import type { BrowserProxyRequest, ClaudeAccountRequest, ConnectionRequest, GoogleKeyRequest, HostAppKeyRequest, McpOauthClientRequest, McpServerRequest, OnePasswordRequest, ProjectEnvRequest, SandboxKeyRequest, SecretRequest, ToolOptionsRequest } from "../shared/ipc";
import { settingsPath } from "../shared/settingsPages";
import { VARIABLE_MAX_BYTES } from "../shared/toolOptions";


const refused = (message: string, fix?: string): { ok: false; error: HubError } => ({
  ok: false,
  error: { code: "invalid", message, ...(fix === undefined ? {} : { fix }) },
});

/** Standard base64 of `crypto_box_seal(value)` for `boxPubKey` (standard base64 of 32 bytes), or why not. */
export const seal = async (boxPubKey: string, value: string): Promise<{ ok: true; sealed: string } | { ok: false; error: HubError }> => {
  const plain = new TextEncoder().encode(value);
  try {
    if (plain.length === 0) return refused("The secret is empty.", "Type or paste the value, then send it.");
    if (plain.length > SECRET_MAX_BYTES) {
      return refused(`The secret is over ${SECRET_MAX_BYTES} bytes.`, "Send a shorter value, or put a file on the machine and send its path.");
    }
    const key = fromBase64(boxPubKey.trim());
    if (key?.length !== 32 || toBase64(key) !== boxPubKey.trim()) {
      return refused("That machine's encryption key isn't valid.", "Restart fleetd on that machine so it sends its key again.");
    }
    // Loaded on the first secret, not at startup: libsodium instantiates its WebAssembly on import.
    const { default: sodium } = await import("libsodium-wrappers");
    await sodium.ready;
    return { ok: true, sealed: toBase64(sodium.crypto_box_seal(plain, key)) };
  } finally {
    plain.fill(0);
  }
};

/** Seals, then hands the box to secret_submit. Only the node's fingerprint of the value comes back. */
export const submitSecret = async (
  request: SecretRequest,
  // Typed against the generated contracts, so a renamed tool or field fails typecheck instead of the hub call.
  call: (tool: "secret_submit", input: ToolInput<"secret_submit">) => Promise<CallOutcome>,
): Promise<SecretOutcome> => {
  const sealed = await seal(request.boxPubKey, request.value);
  if (!sealed.ok) return sealed;
  const out = await call("secret_submit", { requestId: request.requestId, sealed: sealed.sealed, ...(request.save === undefined ? {} : { save: request.save }) });
  if (!out.ok) return out;
  const fingerprint = (out.output as { fingerprint?: unknown } | null)?.fingerprint;
  return { ok: true, fingerprint: typeof fingerprint === "string" ? fingerprint : "" };
};

/** How long sandbox_connect may take: its first check asks the provider from one of the team's machines. */
export const SANDBOX_CONNECT_TIMEOUT_MS = 60_000;

/**
 * The team's own key at a hosted sandbox provider: trimmed, sealed as `{"key":…}` to the hub's own key (sandbox_get's
 * boxPubKey), then sandbox_connect with the provider, whose answer has the hub's first check of it.
 */
export const submitSandboxKey = async (
  request: SandboxKeyRequest,
  call: (tool: "sandbox_connect", input: ToolInput<"sandbox_connect">, timeoutMs?: number) => Promise<CallOutcome>,
): Promise<CallOutcome> => {
  const sealed = await seal(request.boxPubKey, JSON.stringify({ key: request.key.trim() }));
  if (!sealed.ok) return sealed;
  return call("sandbox_connect", { provider: request.provider, sealed: sealed.sealed }, SANDBOX_CONNECT_TIMEOUT_MS);
};

/**
 * "Your own proxy" for the workspace's browsers: the URL checked, sealed as `{"url":…}` to the hub's own key
 * (browser_egress_get's hubBoxKey), then browser_egress_set, whose answer is the workspace's choice as kept.
 */
export const submitBrowserProxy = async (
  request: BrowserProxyRequest,
  call: (tool: "browser_egress_set", input: ToolInput<"browser_egress_set">) => Promise<CallOutcome>,
): Promise<CallOutcome> => {
  const url = request.url.trim();
  const problem = proxyUrlProblem(url);
  if (problem !== undefined) return refused(problem);
  const sealed = await seal(request.boxPubKey, JSON.stringify({ url }));
  if (!sealed.ok) return sealed;
  return call("browser_egress_set", { mode: "proxy", proxySealed: sealed.sealed });
};

/**
 * The person's own OAuth client for an MCP server's sign-in: its secret, trimmed, sealed to the hub's own key
 * (mcp_oauth_start's needsClient.boxPubKey), then mcp_oauth_start with the client. No secret: a public client.
 */
export const submitMcpOauthClient = async (
  request: McpOauthClientRequest,
  call: (tool: "mcp_oauth_start", input: ToolInput<"mcp_oauth_start">) => Promise<CallOutcome>,
): Promise<CallOutcome> => {
  const secret = request.clientSecret.trim();
  let sealedSecret: string | undefined;
  if (secret !== "") {
    const sealed = await seal(request.boxPubKey, secret);
    if (!sealed.ok) return sealed;
    sealedSecret = sealed.sealed;
  }
  return call("mcp_oauth_start", {
    scope: request.scope,
    name: request.name,
    ...(request.hubUrl === undefined ? {} : { hubUrl: request.hubUrl }),
    ...(request.returnTo === undefined ? {} : { returnTo: request.returnTo }),
    client: { clientId: request.clientId.trim(), ...(sealedSecret === undefined ? {} : { sealedSecret }) },
  });
};

/** The hub's own box key, from vault_status (main/vault.ts's, kept out of this module: the web app's first load splits
 * otherwise). */
const hubBoxKey = async (call: (tool: "vault_status", input: ToolInput<"vault_status">) => Promise<CallOutcome>): Promise<{ ok: true; key: string } | { ok: false; error: HubError }> => {
  const status = await call("vault_status", {});
  if (!status.ok) return status;
  const key = (status.output as { hubBoxKey?: unknown } | null)?.hubBoxKey;
  if (typeof key !== "string" || fromBase64(key.trim())?.length !== 32) return { ok: false, error: { code: "failed", message: "The workspace didn't send the key that encrypts your item.", fix: "Update fleetd on the workspace, then try again." } };
  return { ok: true, key };
};

/** How long google_key_set may take: it tries the key at Composio before keeping it. */
export const GOOGLE_KEY_TIMEOUT_MS = 45_000;

/**
 * A self-hosted workspace's own Composio key, for its Google connection: trimmed, sealed as `{"key":…}` to the hub's
 * own key, then google_key_set, which tries it before keeping it. The answer never has the key.
 */
export const submitGoogleKey = async (
  request: GoogleKeyRequest,
  call: <T extends "google_key_set" | "vault_status">(tool: T, input: ToolInput<T>, timeoutMs?: number) => Promise<CallOutcome>,
): Promise<CallOutcome> => {
  const key = request.key.trim().replace(/^["']|["']$/gu, "");
  if (key === "" || /\s/u.test(key) || key.includes("\0")) return refused("That isn't an API key: it has spaces or line breaks in it.", "Copy the key again and paste only the key.");
  const hub = await hubBoxKey(call);
  if (!hub.ok) return hub;
  const sealed = await seal(hub.key, JSON.stringify({ key }));
  if (!sealed.ok) return sealed;
  const authConfigId = request.authConfigId?.trim() ?? "";
  return call("google_key_set", { sealed: sealed.sealed, ...(authConfigId === "" ? {} : { authConfigId }) }, GOOGLE_KEY_TIMEOUT_MS);
};

/** How long host_app_key_set may take: the hub proves Origin's key at the host, which has 30 s to answer. */
export const HOST_APP_KEY_TIMEOUT_MS = 60_000;

/**
 * The private key of a self-hosted workspace's own app on GitCafe or Origin, with the ids of the app: the whole PEM
 * file, sealed as `{"key":…}` to the hub's own key, then host_app_key_set. The answer never has the key.
 */
export const submitHostAppKey = async (
  request: HostAppKeyRequest,
  call: <T extends "host_app_key_set" | "vault_status">(tool: T, input: ToolInput<T>, timeoutMs?: number) => Promise<CallOutcome>,
): Promise<CallOutcome> => {
  const { key: typed, ...app } = request;
  const key = typed.trim();
  if (!/^-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*-----END [A-Z ]*PRIVATE KEY-----$/u.test(key) || key.includes("\0")) {
    const publicHalf = key.includes("PUBLIC KEY");
    return refused(publicHalf ? "That is the public key." : "That isn't a private key file.", "Paste the whole private key file, from -----BEGIN to -----END.");
  }
  const hub = await hubBoxKey(call);
  if (!hub.ok) return hub;
  const sealed = await seal(hub.key, JSON.stringify({ key: `${key}\n` }));
  if (!sealed.ok) return sealed;
  const input: ToolInput<"host_app_key_set"> = {
    host: app.host,
    appId: app.appId,
    ...(app.keyId === undefined ? {} : { keyId: app.keyId }),
    ...(app.slug === undefined ? {} : { slug: app.slug }),
    ...(app.redirect === undefined ? {} : { redirect: app.redirect }),
    sealed: sealed.sealed,
  };
  return call("host_app_key_set", input, HOST_APP_KEY_TIMEOUT_MS);
};

/**
 * A project's environment changes: each secret's value sealed to the project machine's key, then project_env_set.
 * Plain values go as typed. The hub's answer lists the variables with a secret's fingerprint, never its value.
 */
export const submitProjectEnv = async (
  request: ProjectEnvRequest,
  call: (tool: "project_env_set", input: ToolInput<"project_env_set">) => Promise<CallOutcome>,
): Promise<CallOutcome> => {
  const set: EnvVarSet[] = [];
  for (const v of request.set) {
    if (v.kind === "plain") {
      set.push({ kind: "plain", name: v.name, value: v.value });
      continue;
    }
    // Any number of lines (a certificate chain, a service account's JSON); only a NUL can't be in an environment.
    if (v.value.includes("\0")) return refused(`${v.name}'s value holds a NUL character.`, "Remove it, then save.");
    if (request.boxPubKey === undefined) {
      return refused("The bot's machine can't store secrets yet: its fleetd is too old.", "Update fleetd on that machine, then save.");
    }
    const sealed = await seal(request.boxPubKey, v.value);
    if (!sealed.ok) return { ok: false, error: { ...sealed.error, message: `${v.name}: ${sealed.error.message}` } };
    set.push({ kind: "secret", name: v.name, sealed: sealed.sealed });
  }
  return call("project_env_set", { machineId: request.machineId, projectId: request.projectId, set, remove: request.remove });
};

/**
 * An MCP server to save: each secret value sealed to every machine in `boxes` (a project server's machine, or every
 * machine for a global one), and each pasted value sealed to the hub's own key (vault_status), which keeps it in the
 * team vault; then mcp_server_set. Plain values, kept secrets and vault items go as they are. The hub's answer has
 * the server with a secret by the machines that hold it, a pasted value as its vault item, never a value.
 */
export const submitMcpServer = async (
  request: McpServerRequest,
  call: <T extends "mcp_server_set" | "vault_status">(tool: T, input: ToolInput<T>) => Promise<CallOutcome>,
): Promise<CallOutcome> => {
  // The hub's own key, read on the first pasted value.
  let hub: { ok: true; key: string } | { ok: false; error: HubError } | undefined;
  const values = async (list: McpServerRequest["env"]): Promise<{ ok: true; set: McpValueSet[] } | { ok: false; error: HubError }> => {
    const set: McpValueSet[] = [];
    for (const v of list) {
      if (v.kind === "paste") {
        if (v.value.includes("\0")) return refused(`${v.name}'s value holds a NUL character.`, "Remove it, then save.");
        hub ??= await hubBoxKey(call);
        if (!hub.ok) return hub;
        const one = await seal(hub.key, JSON.stringify({ value: v.value }));
        if (!one.ok) return { ok: false, error: { ...one.error, message: `${v.name}: ${one.error.message}` } };
        set.push({ kind: "paste", name: v.name, sealed: one.sealed, ...(v.prefix === undefined ? {} : { prefix: v.prefix }) });
        continue;
      }
      if (v.kind === "vault") {
        set.push({ kind: "vault", name: v.name, itemId: v.itemId, ...(v.field === undefined ? {} : { field: v.field }), ...(v.prefix === undefined ? {} : { prefix: v.prefix }) });
        continue;
      }
      if (v.kind !== "secret") {
        set.push(v);
        continue;
      }
      if (v.value.includes("\0")) return refused(`${v.name}'s value holds a NUL character.`, "Remove it, then save.");
      if (request.boxes.length === 0) {
        return refused("No machine can keep the key yet: the fleetd on them is too old.", "Update fleetd on your machines, then save.");
      }
      const sealed: Array<{ machineId: string; sealed: string }> = [];
      for (const box of request.boxes) {
        const one = await seal(box.boxPubKey, v.value);
        if (!one.ok) return { ok: false, error: { ...one.error, message: `${v.name} for ${box.machineId}: ${one.error.message}` } };
        sealed.push({ machineId: box.machineId, sealed: one.sealed });
      }
      set.push({ kind: "secret", name: v.name, sealed });
    }
    return { ok: true, set };
  };
  const env = await values(request.env);
  if (!env.ok) return env;
  const headers = await values(request.headers);
  if (!headers.ok) return headers;
  const transport = request.transport.type === "stdio" ? { type: "stdio" as const, command: request.transport.command, args: request.transport.args } : request.transport;
  return call("mcp_server_set", {
    scope: request.scope,
    name: request.name,
    enabled: request.enabled,
    roles: request.roles,
    transport,
    env: env.set,
    headers: headers.set,
    ...(request.projects === undefined ? {} : { projects: request.projects }),
    ...(request.integration === undefined
      ? {}
      : { integration: request.integration.readTools === undefined ? {} : { readTools: request.integration.readTools } }),
  });
};

/** One value sealed to each machine in `boxes`, as the Claude account tools take it. */
const sealEach = async (
  boxes: ClaudeAccountRequest["boxes"],
  value: string,
): Promise<{ ok: true; sealed: Array<{ machineId: string; sealed: string }> } | { ok: false; error: HubError }> => {
  if (boxes.length === 0) return refused("No machine can keep the key yet.", `Connect a computer in ${settingsPath(false, "Machines")}, then save it again.`);
  const sealed: Array<{ machineId: string; sealed: string }> = [];
  for (const box of boxes) {
    const one = await seal(box.boxPubKey, value);
    if (!one.ok) return { ok: false, error: { ...one.error, message: `${box.machineId}: ${one.error.message}` } };
    sealed.push({ machineId: box.machineId, sealed: one.sealed });
  }
  return { ok: true, sealed };
};

/**
 * A Claude account's secret: the hub's API key (with its endpoint; no key keeps the saved one) or the person's own
 * `claude setup-token` token, sealed to every machine agents run on, then claude_hub_api_set or
 * claude_subscription_set; or the team's Gemini key (with its endpoint), then gemini_key_set; or the workspace's OpenAI key (with its endpoint), then openai_key_set. One line, no spaces: a value pasted with its line break or quotes is trimmed, anything
 * else refused here. The hub's answer has where it is sealed, by fingerprint, never the value.
 */
export const submitClaudeAccount = async (
  request: ClaudeAccountRequest,
  call: <T extends "claude_hub_api_set" | "claude_subscription_set" | "gemini_key_set" | "openai_key_set" | "xai_key_set">(tool: T, input: ToolInput<T>) => Promise<CallOutcome>,
): Promise<CallOutcome> => {
  if (request.account === "mine") {
    const bad = claudeTokenProblem(request.token);
    if (bad !== null) return refused(bad.message, bad.fix);
    const token = request.token.trim().replace(/^["']|["']$/gu, "");
    const sealed = await sealEach(request.boxes, token);
    if (!sealed.ok) return sealed;
    return call("claude_subscription_set", { sealed: sealed.sealed });
  }
  const value = request.key?.trim().replace(/^["']|["']$/gu, "");
  if (value !== undefined && (value === "" || /\s/u.test(value) || value.includes("\0"))) {
    return request.account === "hub_api"
      ? refused("That isn't an API key: it has spaces or line breaks in it.", "Copy the key again from the Claude Console and paste only the key.")
      : request.account === "gemini"
        ? refused("That isn't an API key: it has spaces or line breaks in it.", "Copy the key again from Google AI Studio and paste only the key.")
        : refused("That isn't an API key: it has spaces or line breaks in it.", `Copy the key again from ${request.account === "xai" ? "console.x.ai" : "platform.openai.com"} and paste only the key.`);
  }
  const endpoint = request.endpoint === undefined ? {} : { endpoint: request.endpoint.replace(/\/+$/u, "") };
  if (endpoint.endpoint !== undefined && !/^https?:\/\/\S{1,500}$/u.test(endpoint.endpoint)) {
    return refused(
      "The endpoint isn't an http:// or https:// URL.",
      `Paste the gateway's base URL, such as https://gateway.example.com, or leave it empty for ${request.account === "gemini" ? "Google" : request.account === "openai" ? "OpenAI" : request.account === "xai" ? "xAI" : "Anthropic"}'s own.`,
    );
  }
  const tool = request.account === "hub_api" ? "claude_hub_api_set" : `${request.account}_key_set` as const;
  if (value === undefined) return call(tool, { sealed: [], ...endpoint });
  const sealed = await sealEach(request.boxes, value);
  if (!sealed.ok) return sealed;
  return call(tool, { sealed: sealed.sealed, ...endpoint });
};

/** The hub's test may wait on a slow address, and asks a model on up to three paths. */
export const CONNECTION_TEST_TIMEOUT_MS = 120_000;

/** An endpoint to add or change: its key trimmed and sealed to every machine agents run on, then the hub's one call,
 * which tests it before it saves. The answer never holds the key. */
export const submitConnection = async (
  request: ConnectionRequest,
  call: <T extends "ai_connection_add" | "ai_connection_set">(tool: T, input: ToolInput<T>, timeoutMs?: number) => Promise<CallOutcome>,
): Promise<CallOutcome> => {
  const { id, name, address, model, noKey } = request;
  const key = request.key?.trim().replace(/^["']|["']$/gu, "");
  if (key !== undefined && (key === "" || /\s/u.test(key) || key.includes("\0"))) return refused("That isn't an API key: it has spaces or line breaks in it.", "Copy the key again and paste only the key.");
  const sealed = key === undefined ? undefined : await sealEach(request.boxes, key);
  if (sealed?.ok === false) return sealed;
  const input = { name, address, ...(model === undefined ? {} : { model }), ...(sealed === undefined ? {} : { sealed: sealed.sealed }) };
  return id === undefined ? call("ai_connection_add", input, CONNECTION_TEST_TIMEOUT_MS) : call("ai_connection_set", { connectionId: id, ...input, ...(noKey === true && key === undefined ? { noKey } : {}) }, CONNECTION_TEST_TIMEOUT_MS);
};

/** The hub starts the tool once before it saves, and a machine without the tool installs it first. */
export const TOOL_OPTIONS_TIMEOUT_MS = 300_000;

/** A coding tool's flags and variables: each typed value sealed to every machine agents run on, then tool_options_set,
 * which saves only what the tool started with. No answer or refusal here repeats a value. */
export const submitToolOptions = async (
  request: ToolOptionsRequest,
  call: (tool: "tool_options_set", input: ToolInput<"tool_options_set">, timeoutMs?: number) => Promise<CallOutcome>,
): Promise<CallOutcome> => {
  const variables: ToolInput<"tool_options_set">["variables"] = [];
  for (const { name, value } of request.variables) {
    if (value === undefined) {
      variables.push({ name });
      continue;
    }
    if (/\p{Cc}/u.test(value)) return refused(`${name}'s value has a line break in it.`, "Type it on one line.");
    if (new TextEncoder().encode(value).length > VARIABLE_MAX_BYTES) return refused(`${name}'s value is over ${String(VARIABLE_MAX_BYTES / 1024)} KiB.`, "Put it in a file, and give the file's path.");
    const sealed = await sealEach(request.boxes, value);
    if (!sealed.ok) return { ok: false, error: { ...sealed.error, message: `${name}: ${sealed.error.message}` } };
    variables.push({ name, sealed: sealed.sealed });
  }
  return call("tool_options_set", { tool: request.tool, flags: request.flags, variables }, TOOL_OPTIONS_TIMEOUT_MS);
};

/**
 * A person's 1Password service account token, sealed to every machine agents run on, then onepassword_set. One line
 * starting ops_: a value pasted with its line break or quotes is trimmed, anything else refused here, before it goes
 * anywhere. The hub's answer has where it is sealed, by fingerprint, never the value.
 */
export const submitOnePassword = async (
  request: OnePasswordRequest,
  call: (tool: "onepassword_set", input: ToolInput<"onepassword_set">) => Promise<CallOutcome>,
): Promise<CallOutcome> => {
  const value = request.token.trim().replace(/^["']|["']$/gu, "");
  if (value === "" || /\s/u.test(value) || value.includes("\0") || !value.startsWith("ops_")) {
    return refused("That isn't a service account token: one starts with ops_.", "In 1Password, copy the service account's token again and paste only the token.");
  }
  const sealed = await sealEach(request.boxes, value);
  if (!sealed.ok) return sealed;
  return call("onepassword_set", { sealed: sealed.sealed });
};
