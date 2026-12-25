import sodium from "libsodium-wrappers";
import { describe, expect, it } from "vitest";
import rust from "./secret.rust-seal.json";
import { SECRET_MAX_BYTES } from "../shared/contracts";
import { IPC } from "../shared/channels";
import { parseRequest } from "../shared/ipc";
import { CONNECTION_TEST_TIMEOUT_MS } from "../shared/accountKeys";
import { GOOGLE_KEY_TIMEOUT_MS, HOST_APP_KEY_TIMEOUT_MS, seal, submitClaudeAccount, submitConnection, submitGoogleKey, submitHostAppKey, submitMcpOauthClient, submitMcpServer, submitOnePassword, SANDBOX_CONNECT_TIMEOUT_MS, submitBrowserProxy, submitProjectEnv, submitSandboxKey, submitSecret, submitToolOptions, TOOL_OPTIONS_TIMEOUT_MS } from "./secret";

const bytes = (b64: string) => new Uint8Array(Buffer.from(b64, "base64"));

describe("sealing a secret ask's value", () => {
  it("speaks the Rust format: opens what Rust's crypto_box sealed, and seals what that key opens", async () => {
    await sodium.ready;
    const [pk, sk] = [bytes(rust.publicKey), bytes(rust.secretKey)];
    expect(sodium.to_string(sodium.crypto_box_seal_open(bytes(rust.sealed), pk, sk))).toBe(rust.message);
    const ours = await seal(rust.publicKey, rust.message);
    if (!ours.ok) throw new Error(ours.error.message);
    const box = bytes(ours.sealed);
    // Ephemeral public key (32) + MAC (16) + the message, as libsodium and seal.rs lay it out.
    expect(box.length).toBe(48 + new TextEncoder().encode(rust.message).length);
    expect(sodium.to_string(sodium.crypto_box_seal_open(box, pk, sk))).toBe(rust.message);
    const other = sodium.crypto_box_keypair();
    expect(() => sodium.crypto_box_seal_open(box, other.publicKey, other.privateKey)).toThrow();
  });

  it("takes a 64 KB value from the page to the hub, and refuses one byte more with why", async () => {
    const fromPage = (value: string) => parseRequest(IPC.secretSubmit, ["hub", { requestId: "Q7", boxPubKey: rust.publicKey, value }]);
    const submit = async (value: string) => {
      const parsed = fromPage(value);
      if (!parsed.ok) throw new Error("refused at the IPC boundary");
      let sealed = "";
      const out = await submitSecret(parsed.args[1], (_tool, input) => {
        sealed = input.sealed;
        return Promise.resolve({ ok: true, output: { requestId: "Q7", fingerprint: "ab12cd34" } });
      });
      return { out, sealed };
    };
    const full = await submit("k".repeat(SECRET_MAX_BYTES));
    expect(full.out).toEqual({ ok: true, fingerprint: "ab12cd34" });
    expect(bytes(full.sealed).length).toBe(48 + SECRET_MAX_BYTES);
    expect(fromPage("k".repeat(SECRET_MAX_BYTES + 1)).ok).toBe(false);
    // Within the string bound, past the byte cap: main says so.
    const wide = await submit("é".repeat(SECRET_MAX_BYTES / 2 + 1));
    expect(wide.out).toMatchObject({ ok: false, error: { message: `The secret is over ${SECRET_MAX_BYTES} bytes.` } });
  });

  it("submits only the sealed box and returns only the fingerprint", async () => {
    const sent: unknown[] = [];
    const out = await submitSecret({ requestId: "Q7", boxPubKey: rust.publicKey, value: "hunter2" }, (tool, input) => {
      sent.push(tool, input);
      return Promise.resolve({ ok: true, output: { requestId: "Q7", fingerprint: "ab12cd34" } });
    });
    expect(out).toEqual({ ok: true, fingerprint: "ab12cd34" });
    expect(sent[0]).toBe("secret_submit");
    expect(JSON.stringify(sent[1])).not.toContain("hunter2");
  });

  it("sends a bot's plain values as typed and its secrets only sealed, and takes a secret of several lines but not a NUL", async () => {
    await sodium.ready;
    const [pk, sk] = [bytes(rust.publicKey), bytes(rust.secretKey)];
    const sent: unknown[] = [];
    const call = (tool: string, input: unknown) => {
      sent.push(tool, input);
      return Promise.resolve({ ok: true as const, output: { env: [] } });
    };
    const request = {
      machineId: "devbox",
      projectId: "p1",
      boxPubKey: rust.publicKey,
      set: [
        { kind: "plain" as const, name: "API_URL", value: "https://staging.example" },
        { kind: "secret" as const, name: "STRIPE_KEY", value: "sk_test_hunter2" },
      ],
      remove: ["OLD"],
    };
    expect((await submitProjectEnv(request, call)).ok).toBe(true);
    expect(sent[0]).toBe("project_env_set");
    const input = sent[1] as { set: Array<{ kind: string; value?: string; sealed?: string }>; remove: string[] };
    expect(JSON.stringify(input)).not.toContain("sk_test_hunter2");
    expect(input.set[0]).toEqual({ kind: "plain", name: "API_URL", value: "https://staging.example" });
    expect(input.remove).toEqual(["OLD"]);
    expect(sodium.to_string(sodium.crypto_box_seal_open(bytes(input.set[1]?.sealed ?? ""), pk, sk))).toBe("sk_test_hunter2");

    sent.length = 0;
    const nul = await submitProjectEnv({ ...request, set: [{ kind: "secret", name: "K", value: "a\0b" }] }, call);
    expect(nul.ok).toBe(false);
    const noKey = await submitProjectEnv({ ...request, boxPubKey: undefined, set: [{ kind: "secret", name: "K", value: "v" }] }, call);
    expect(noKey.ok).toBe(false);
    expect(sent).toEqual([]);

    // A certificate chain: sealed with every newline in it.
    const chain = "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIU\n-----END CERTIFICATE-----\n";
    expect((await submitProjectEnv({ ...request, set: [{ kind: "secret", name: "TLS_CHAIN", value: chain }] }, call)).ok).toBe(true);
    const sealed = (sent[1] as { set: Array<{ sealed?: string }> }).set[0]?.sealed ?? "";
    expect(sodium.to_string(sodium.crypto_box_seal_open(bytes(sealed), pk, sk))).toBe(chain);
  });

  it("seals an MCP server's secret to every machine given, sends plain and kept values as they are, and checks the request", async () => {
    await sodium.ready;
    const [pk, sk] = [bytes(rust.publicKey), bytes(rust.secretKey)];
    const other = sodium.crypto_box_keypair();
    const otherKey = Buffer.from(other.publicKey).toString("base64");
    const sent: unknown[] = [];
    const call = (tool: string, input: unknown) => {
      sent.push(tool, input);
      return Promise.resolve({ ok: true as const, output: {} });
    };
    const request = {
      scope: { kind: "global" as const },
      name: "github",
      enabled: true,
      roles: { lead: true, writers: true, reviewers: false },
      transport: { type: "http" as const, url: "https://api.example.com/mcp" },
      env: [],
      headers: [
        { kind: "secret" as const, name: "Authorization", value: "Bearer ghp_hunter2" },
        { kind: "plain" as const, name: "X-Team", value: "core" },
        { kind: "keep" as const, name: "X-Old" },
      ],
      boxes: [
        { machineId: "devbox", boxPubKey: rust.publicKey },
        { machineId: "laptop", boxPubKey: otherKey },
      ],
    };
    expect(parseRequest(IPC.mcpServerSubmit, ["hub", request]).ok).toBe(true);
    expect(parseRequest(IPC.mcpServerSubmit, ["hub", { ...request, name: "a b" }]).ok).toBe(false);
    expect((await submitMcpServer(request, call)).ok).toBe(true);
    expect(sent[0]).toBe("mcp_server_set");
    const input = sent[1] as { headers: Array<{ kind: string; sealed?: Array<{ machineId: string; sealed: string }> }> };
    expect(JSON.stringify(input)).not.toContain("ghp_hunter2");
    const [secret, plain, keep] = input.headers;
    expect(secret?.sealed?.map((s) => s.machineId)).toEqual(["devbox", "laptop"]);
    expect(sodium.to_string(sodium.crypto_box_seal_open(bytes(secret?.sealed?.[0]?.sealed ?? ""), pk, sk))).toBe("Bearer ghp_hunter2");
    expect(sodium.to_string(sodium.crypto_box_seal_open(bytes(secret?.sealed?.[1]?.sealed ?? ""), other.publicKey, other.privateKey))).toBe("Bearer ghp_hunter2");
    expect(plain).toEqual({ kind: "plain", name: "X-Team", value: "core" });
    expect(keep).toEqual({ kind: "keep", name: "X-Old" });

    sent.length = 0;
    expect((await submitMcpServer({ ...request, boxes: [] }, call)).ok).toBe(false);
    expect(sent).toEqual([]);
  });
  it("sends a bot's integration with its server, the token sealed and nowhere in the clear", async () => {
    await sodium.ready;
    const sent: unknown[] = [];
    const call = (tool: string, input: unknown) => {
      sent.push(tool, input);
      return Promise.resolve({ ok: true as const, output: {} });
    };
    const request = {
      scope: { kind: "project" as const, machineId: "devbox", projectId: "ada" },
      name: "crm",
      enabled: true,
      roles: { lead: true, writers: false, reviewers: false },
      transport: { type: "stdio" as const, command: "npx", args: ["-y", "crm-mcp"] },
      env: [{ kind: "secret" as const, name: "CRM_TOKEN", value: "crm_hunter2hunter2" }],
      headers: [],
      boxes: [{ machineId: "devbox", boxPubKey: rust.publicKey }],
      integration: { readTools: ["list_contacts"] },
    };
    expect(parseRequest(IPC.mcpServerSubmit, ["hub", request]).ok).toBe(true);
    expect(parseRequest(IPC.mcpServerSubmit, ["hub", { ...request, integration: { kind: "custom" } }]).ok).toBe(false);
    expect((await submitMcpServer(request, call)).ok).toBe(true);
    const input = sent[1] as { integration?: unknown };
    expect(input.integration).toEqual({ readTools: ["list_contacts"] });
    expect(JSON.stringify(sent)).not.toContain("crm_hunter2hunter2");
  });
});

describe("a value pasted in the custom MCP form", () => {
  it("is sealed to the hub's own key, asked of vault_status once, and goes nowhere in the clear", async () => {
    await sodium.ready;
    const hub = sodium.crypto_box_keypair();
    const sent: Array<[string, unknown]> = [];
    const call = (tool: string, input: unknown) => {
      sent.push([tool, input]);
      return Promise.resolve(tool === "vault_status" ? { ok: true as const, output: { hubBoxKey: Buffer.from(hub.publicKey).toString("base64"), locked: false } } : { ok: true as const, output: {} });
    };
    const request = {
      scope: { kind: "global" as const },
      name: "crm",
      enabled: true,
      roles: { lead: true, writers: true, reviewers: true },
      transport: { type: "http" as const, url: "https://crm.example/mcp" },
      env: [],
      headers: [
        { kind: "paste" as const, name: "Authorization", value: "crm_pasted_hunter2", prefix: "Bearer " },
        { kind: "paste" as const, name: "X-Api-Key", value: "crm_other_hunter2" },
      ],
      boxes: [],
    };
    expect(parseRequest(IPC.mcpServerSubmit, ["hub", request]).ok).toBe(true);
    expect(parseRequest(IPC.mcpServerSubmit, ["hub", { ...request, headers: [{ kind: "paste", name: "Authorization", value: "" }] }]).ok).toBe(false);
    expect((await submitMcpServer(request, call)).ok).toBe(true);
    expect(sent.map(([tool]) => tool)).toEqual(["vault_status", "mcp_server_set"]);
    expect(JSON.stringify(sent)).not.toContain("hunter2");
    const headers = (sent[1]?.[1] as { headers: Array<{ kind: string; name: string; sealed: string; prefix?: string }> }).headers;
    const open = (sealed: string): unknown => JSON.parse(sodium.to_string(sodium.crypto_box_seal_open(bytes(sealed), hub.publicKey, hub.privateKey)));
    expect(headers.map((h) => [h.kind, h.name, h.prefix])).toEqual([
      ["paste", "Authorization", "Bearer "],
      ["paste", "X-Api-Key", undefined],
    ]);
    expect(headers.map((h) => open(h.sealed))).toEqual([{ value: "crm_pasted_hunter2" }, { value: "crm_other_hunter2" }]);

    // A hub that doesn't give its key: nothing is saved.
    sent.length = 0;
    const keyless = (tool: string, input: unknown) => {
      sent.push([tool, input]);
      return Promise.resolve({ ok: true as const, output: {} });
    };
    expect((await submitMcpServer(request, keyless)).ok).toBe(false);
    expect(sent.map(([tool]) => tool)).toEqual(["vault_status"]);
  });
});

describe("the team's own key at a hosted sandbox provider", () => {
  it("goes to sandbox_connect as {key} sealed to the hub's own key, with its provider, never in the clear", async () => {
    await sodium.ready;
    const [pk, sk] = [bytes(rust.publicKey), bytes(rust.secretKey)];
    const sent: unknown[] = [];
    const call = (tool: string, input: unknown, timeoutMs?: number) => {
      sent.push(tool, input, timeoutMs);
      return Promise.resolve({ ok: true as const, output: {} });
    };
    const key = "boat_0123456789abcdef";
    const request = { boxPubKey: rust.publicKey, provider: "boat", key: `  ${key}\n` };
    expect(parseRequest(IPC.sandboxKeySubmit, ["hub", request]).ok).toBe(true);
    expect(parseRequest(IPC.sandboxKeySubmit, ["hub", { ...request, key: "   " }]).ok).toBe(false);
    expect(parseRequest(IPC.sandboxKeySubmit, ["hub", { ...request, provider: "Boat!" }]).ok).toBe(false);
    // An older app's self-hosted E2B domain is no field any more.
    expect(parseRequest(IPC.sandboxKeySubmit, ["hub", { ...request, domain: "e2b.example.com" }]).ok).toBe(false);
    expect((await submitSandboxKey(request, call)).ok).toBe(true);
    expect(sent[0]).toBe("sandbox_connect");
    const input = sent[1] as { provider: string; sealed: string };
    expect(Object.keys(input).sort()).toEqual(["provider", "sealed"]);
    expect(input).toMatchObject({ provider: "boat" });
    expect(JSON.stringify(input)).not.toContain(key);
    expect(JSON.parse(sodium.to_string(sodium.crypto_box_seal_open(bytes(input.sealed), pk, sk)))).toEqual({ key });
    expect(sent[2]).toBe(SANDBOX_CONNECT_TIMEOUT_MS);

  });
});

describe("a self-hosted workspace's own Composio key", () => {
  it("goes to google_key_set as {key} sealed to the hub's own key, never in the clear", async () => {
    await sodium.ready;
    const [pk, sk] = [bytes(rust.publicKey), bytes(rust.secretKey)];
    const sent: unknown[][] = [];
    const call = (tool: string, input: unknown, timeoutMs?: number) => {
      sent.push([tool, input, timeoutMs]);
      return Promise.resolve({ ok: true as const, output: tool === "vault_status" ? { hubBoxKey: rust.publicKey } : { ok: true } });
    };
    const key = "ak_0123456789abcdef";
    expect(parseRequest(IPC.googleKeySubmit, ["hub", { key }]).ok).toBe(true);
    expect(parseRequest(IPC.googleKeySubmit, ["hub", { key: "" }]).ok).toBe(false);
    expect((await submitGoogleKey({ key: `  ${key}\n`, authConfigId: " ac_1 " }, call)).ok).toBe(true);
    expect(sent.map(([tool]) => tool)).toEqual(["vault_status", "google_key_set"]);
    const input = sent[1]?.[1] as { sealed: string; authConfigId: string };
    expect(Object.keys(input).sort()).toEqual(["authConfigId", "sealed"]);
    expect(input.authConfigId).toBe("ac_1");
    expect(sent[1]?.[2]).toBe(GOOGLE_KEY_TIMEOUT_MS);
    expect(JSON.stringify(sent)).not.toContain(key);
    expect(JSON.parse(sodium.to_string(sodium.crypto_box_seal_open(bytes(input.sealed), pk, sk)))).toEqual({ key });

    sent.length = 0;
    const refused = await submitGoogleKey({ key: "two words" }, call);
    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused)).not.toContain("two words");
    expect(sent).toEqual([]);
  });
});

describe("the key of the workspace's own app on a git host", () => {
  it("goes to host_app_key_set as the whole file sealed to the hub's own key; a public key or a scrap goes nowhere", async () => {
    await sodium.ready;
    const [pk, sk] = [bytes(rust.publicKey), bytes(rust.secretKey)];
    const sent: Array<[string, unknown, number | undefined]> = [];
    const call = (tool: string, input: unknown, timeoutMs?: number) => {
      sent.push([tool, input, timeoutMs]);
      return Promise.resolve({ ok: true as const, output: tool === "vault_status" ? { hubBoxKey: rust.publicKey } : { app: {} } });
    };
    const body = "c3RhbmQtaW4ga2V5\nbW9yZSBvZiBpdA==";
    const key = `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`;
    const request = { host: "gitcafe" as const, appId: "app_1", keyId: "fleetd-1", slug: "fleetd-acme", key: `\n${key}\n\n` };
    expect(parseRequest(IPC.hostAppKeySubmit, ["hub", request]).ok).toBe(true);
    expect(parseRequest(IPC.hostAppKeySubmit, ["hub", { ...request, host: "github" }]).ok).toBe(false);
    expect((await submitHostAppKey(request, call)).ok).toBe(true);
    expect(sent.map(([tool]) => tool)).toEqual(["vault_status", "host_app_key_set"]);
    const { sealed, ...rest } = sent[1]?.[1] as { sealed: string };
    expect(rest).toEqual({ host: "gitcafe", appId: "app_1", keyId: "fleetd-1", slug: "fleetd-acme" });
    expect(sent[1]?.[2]).toBe(HOST_APP_KEY_TIMEOUT_MS);
    expect(JSON.stringify(sent)).not.toContain("c3RhbmQtaW4");
    expect(JSON.parse(sodium.to_string(sodium.crypto_box_seal_open(bytes(sealed), pk, sk)))).toEqual({ key: `${key}\n` });

    sent.length = 0;
    const half = await submitHostAppKey({ ...request, key: key.replaceAll("PRIVATE", "PUBLIC") }, call);
    expect(half).toMatchObject({ ok: false, error: { message: "That is the public key." } });
    const scrap = await submitHostAppKey({ ...request, key: body }, call);
    expect(scrap).toMatchObject({ ok: false, error: { message: "That isn't a private key file." } });
    expect(JSON.stringify([half, scrap])).not.toContain("c3RhbmQtaW4");
    expect(sent).toEqual([]);
  });
});

describe("the workspace's own proxy for its browsers", () => {
  it("goes to browser_egress_set as {url} sealed to the hub's own key, never in the clear; a URL it can't use goes nowhere", async () => {
    await sodium.ready;
    const [pk, sk] = [bytes(rust.publicKey), bytes(rust.secretKey)];
    const sent: unknown[] = [];
    const call = (tool: string, input: unknown) => {
      sent.push(tool, input);
      return Promise.resolve({ ok: true as const, output: {} });
    };
    const url = "http://ada:hunter2hunter2@proxy.example.com:8080";
    const request = { boxPubKey: rust.publicKey, url: ` ${url} ` };
    expect(parseRequest(IPC.browserProxySubmit, ["hub", request]).ok).toBe(true);
    expect(parseRequest(IPC.browserProxySubmit, ["hub", { ...request, url: "  " }]).ok).toBe(false);
    expect((await submitBrowserProxy(request, call)).ok).toBe(true);
    expect(sent[0]).toBe("browser_egress_set");
    const input = sent[1] as { mode: string; proxySealed: string };
    expect(Object.keys(input).sort()).toEqual(["mode", "proxySealed"]);
    expect(input.mode).toBe("proxy");
    expect(JSON.stringify(sent)).not.toContain("hunter2hunter2");
    expect(JSON.parse(sodium.to_string(sodium.crypto_box_seal_open(bytes(input.proxySealed), pk, sk)))).toEqual({ url });

    sent.length = 0;
    const refused = await submitBrowserProxy({ ...request, url: "ftp://ada:hunter2hunter2@proxy.example.com:21" }, call);
    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused)).not.toContain("hunter2hunter2");
    expect(sent).toEqual([]);
  });
});

describe("a person's own OAuth client for an MCP server's sign-in", () => {
  it("goes to mcp_oauth_start with its secret sealed to the hub's own key, and a public client with none", async () => {
    await sodium.ready;
    const [pk, sk] = [bytes(rust.publicKey), bytes(rust.secretKey)];
    const sent: unknown[] = [];
    const call = (tool: string, input: unknown) => {
      sent.push(tool, input);
      return Promise.resolve({ ok: true as const, output: { redirectUri: "http://devbox:4790/oauth/callback" } });
    };
    const scope = { kind: "project" as const, machineId: "devbox", projectId: "ada" };
    const returnTo = "http://127.0.0.1:53111/r/one";
    const request = { scope, name: "mail", hubUrl: "http://devbox:4790", returnTo, boxPubKey: rust.publicKey, clientId: " my-client ", clientSecret: "s3cret-devbox\n" };
    expect(parseRequest(IPC.mcpOauthClientSubmit, ["hub", request]).ok).toBe(true);
    // The team's sign-in too (D592); anything else no.
    expect(parseRequest(IPC.mcpOauthClientSubmit, ["hub", { ...request, scope: { kind: "global" } }]).ok).toBe(true);
    expect(parseRequest(IPC.mcpOauthClientSubmit, ["hub", { ...request, scope: { kind: "everyone" } }]).ok).toBe(false);
    expect((await submitMcpOauthClient(request, call)).ok).toBe(true);
    expect(sent[0]).toBe("mcp_oauth_start");
    const input = sent[1] as { client: { clientId: string; sealedSecret: string } };
    expect(JSON.stringify(input)).not.toContain("s3cret");
    expect(input).toMatchObject({ scope, name: "mail", hubUrl: "http://devbox:4790", returnTo, client: { clientId: "my-client" } });
    expect(sodium.to_string(sodium.crypto_box_seal_open(bytes(input.client.sealedSecret), pk, sk))).toBe("s3cret-devbox");

    sent.length = 0;
    await submitMcpOauthClient({ ...request, clientSecret: "  " }, call);
    expect(sent[1]).toMatchObject({ client: { clientId: "my-client" } });
    expect((sent[1] as { client: object }).client).not.toHaveProperty("sealedSecret");
  });
});

describe("a Claude account's key or token", () => {
  const TOKEN = "sk-ant-oat01-devbox-token_AAAA";
  const KEY = "sk-ant-api03-devbox-key_BBBB";

  const run = async (request: unknown) => {
    const parsed = parseRequest(IPC.claudeAccountSubmit, ["hub", request]);
    if (!parsed.ok) throw new Error(`refused at the IPC boundary: ${parsed.reason}`);
    const sent: Array<{ tool: string; input: unknown }> = [];
    const out = await submitClaudeAccount(parsed.args[1], (tool, input) => {
      sent.push({ tool, input });
      return Promise.resolve({ ok: true, output: { me: {}, missingOn: ["buildbox"] } });
    });
    return { out, sent };
  };

  it("seals a person's token to every machine for claude_subscription_set, trimmed, and never sends it in the clear", async () => {
    await sodium.ready;
    const [pk, sk] = [bytes(rust.publicKey), bytes(rust.secretKey)];
    const boxes = [
      { machineId: "devbox", boxPubKey: rust.publicKey },
      { machineId: "buildbox", boxPubKey: rust.publicKey },
    ];
    const { out, sent } = await run({ account: "mine", token: `  "${TOKEN}"\n`, boxes });
    expect(out).toMatchObject({ ok: true, output: { missingOn: ["buildbox"] } });
    expect(sent.map((s) => s.tool)).toEqual(["claude_subscription_set"]);
    expect(JSON.stringify(sent)).not.toContain(TOKEN);
    const input = sent[0]?.input as { sealed: Array<{ machineId: string; sealed: string }> };
    expect(input.sealed.map((s) => s.machineId)).toEqual(["devbox", "buildbox"]);
    for (const s of input.sealed) expect(sodium.to_string(sodium.crypto_box_seal_open(bytes(s.sealed), pk, sk))).toBe(TOKEN);

    for (const wrong of ["not-a-valid-token", "two words", KEY]) {
      const bad = await run({ account: "mine", token: wrong, boxes });
      expect(bad.out.ok).toBe(false);
      if (!bad.out.ok) {
        expect(bad.out.error.fix).toContain("sk-ant-oat");
        expect(`${bad.out.error.message} ${bad.out.error.fix}`).not.toContain("setup-token");
      }
      expect(bad.sent).toEqual([]);
    }
  });

  it("seals the hub's key with its endpoint, and an endpoint change alone keeps the saved key", async () => {
    const boxes = [{ machineId: "devbox", boxPubKey: rust.publicKey }];
    const set = await run({ account: "hub_api", key: KEY, endpoint: "https://gateway.devbox.example/", boxes });
    expect(set.sent[0]).toMatchObject({ tool: "claude_hub_api_set", input: { endpoint: "https://gateway.devbox.example", sealed: [{ machineId: "devbox" }] } });
    expect(JSON.stringify(set.sent)).not.toContain(KEY);
    const keep = await run({ account: "hub_api", endpoint: "https://gateway.devbox.example/v2", boxes });
    expect(keep.sent).toEqual([{ tool: "claude_hub_api_set", input: { sealed: [], endpoint: "https://gateway.devbox.example/v2" } }]);
  });

  it("seals a Grok Build workspace key to the machine before xai_key_set", async () => {
    await sodium.ready;
    const boxes = [{ machineId: "devbox", boxPubKey: rust.publicKey }];
    const value = "xai-devbox-test";
    const set = await run({ account: "xai", key: value, boxes });
    expect(set.sent.map((entry) => entry.tool)).toEqual(["xai_key_set"]);
    expect(JSON.stringify(set.sent)).not.toContain(value);
    const input = set.sent[0]?.input as { sealed: Array<{ sealed: string }> };
    expect(sodium.to_string(sodium.crypto_box_seal_open(bytes(input.sealed[0]?.sealed ?? ""), bytes(rust.publicKey), bytes(rust.secretKey)))).toBe(value);
  });

  it("seals the team's Gemini key to every machine for gemini_key_set, with its endpoint, never in the clear", async () => {
    await sodium.ready;
    const [pk, sk] = [bytes(rust.publicKey), bytes(rust.secretKey)];
    const GEMINI = "AIzaSy-devbox-gemini_CCCC";
    const boxes = [{ machineId: "devbox", boxPubKey: rust.publicKey }];
    const set = await run({ account: "gemini", key: ` ${GEMINI}\n`, endpoint: "https://gw.devbox.example/", boxes });
    expect(set.sent.map((s) => s.tool)).toEqual(["gemini_key_set"]);
    expect(JSON.stringify(set.sent)).not.toContain(GEMINI);
    const input = set.sent[0]?.input as { endpoint: string; sealed: Array<{ machineId: string; sealed: string }> };
    expect(input.endpoint).toBe("https://gw.devbox.example");
    expect(sodium.to_string(sodium.crypto_box_seal_open(bytes(input.sealed[0]?.sealed ?? ""), pk, sk))).toBe(GEMINI);
    const bad = await run({ account: "gemini", key: "two words", boxes });
    expect(bad.out).toMatchObject({ ok: false, error: { message: "That isn't an API key: it has spaces or line breaks in it.", fix: "Copy the key again from Google AI Studio and paste only the key." } });
    expect(bad.sent).toEqual([]);
  });
});

describe("a person's 1Password token", () => {
  it("seals it to every machine for onepassword_set, trimmed, and refuses anything but one ops_ line before sending", async () => {
    await sodium.ready;
    const [pk, sk] = [bytes(rust.publicKey), bytes(rust.secretKey)];
    const TOKEN = "ops_devbox-service-account_CCCC";
    const boxes = [
      { machineId: "devbox", boxPubKey: rust.publicKey },
      { machineId: "buildbox", boxPubKey: rust.publicKey },
    ];
    const sent: Array<{ tool: string; input: unknown }> = [];
    const call = (tool: "onepassword_set", input: unknown) => {
      sent.push({ tool, input });
      return Promise.resolve({ ok: true as const, output: { token: {} } });
    };
    const parsed = parseRequest(IPC.onePasswordSubmit, ["hub", { token: ` "${TOKEN}"\n`, boxes }]);
    if (!parsed.ok) throw new Error(`refused at the IPC boundary: ${parsed.reason}`);
    expect((await submitOnePassword(parsed.args[1], call)).ok).toBe(true);
    expect(sent.map((c) => c.tool)).toEqual(["onepassword_set"]);
    expect(JSON.stringify(sent[0]?.input)).not.toContain(TOKEN);
    const input = sent[0]?.input as { sealed: Array<{ machineId: string; sealed: string }> };
    expect(input.sealed.map((b) => b.machineId)).toEqual(["devbox", "buildbox"]);
    for (const box of input.sealed) expect(sodium.to_string(sodium.crypto_box_seal_open(bytes(box.sealed), pk, sk))).toBe(TOKEN);

    sent.length = 0;
    for (const wrong of ["hunter2", "ops_one two", "eyJhbGciOi"]) {
      const out = await submitOnePassword({ token: wrong, boxes }, call);
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.error.message).toContain("ops_");
    }
    const none = await submitOnePassword({ token: TOKEN, boxes: [] }, call);
    expect(none.ok).toBe(false);
    expect(sent).toEqual([]);
  });
});

describe("a model endpoint's key", () => {
  const KEY = "sk-made-up-devbox-key";
  const run = async (request: unknown) => {
    const parsed = parseRequest(IPC.connectionSubmit, ["hub", request]);
    if (!parsed.ok) throw new Error(`refused at the IPC boundary: ${parsed.reason}`);
    const sent: Array<{ tool: string; input: unknown; timeoutMs?: number | undefined }> = [];
    const out = await submitConnection(parsed.args[1], (tool, input, timeoutMs) => {
      sent.push({ tool, input, timeoutMs });
      return Promise.resolve({ ok: true, output: { connection: {} } });
    });
    return { out, sent };
  };
  const boxes = [
    { machineId: "devbox", boxPubKey: rust.publicKey },
    { machineId: "buildbox", boxPubKey: rust.publicKey },
  ];
  const at = { name: "Acme", address: "https://acme.example/v1" };

  it("goes to ai_connection_add sealed to every machine, trimmed, never in the clear, and waits out a slow test", async () => {
    await sodium.ready;
    const { sent } = await run({ ...at, key: ` "${KEY}"\n`, model: { id: "acme/m1", context: 128_000 }, boxes });
    expect(sent).toMatchObject([{ tool: "ai_connection_add", input: { ...at, model: { id: "acme/m1", context: 128_000 } }, timeoutMs: CONNECTION_TEST_TIMEOUT_MS }]);
    expect(JSON.stringify(sent)).not.toContain(KEY);
    const { sealed } = sent[0]?.input as { sealed: Array<{ machineId: string; sealed: string }> };
    expect(sealed.map((s) => s.machineId)).toEqual(["devbox", "buildbox"]);
    for (const s of sealed) expect(sodium.to_string(sodium.crypto_box_seal_open(bytes(s.sealed), bytes(rust.publicKey), bytes(rust.secretKey)))).toBe(KEY);
  });

  it("is left out where none was typed: an endpoint without one, and a change that keeps the saved one", async () => {
    expect((await run({ ...at, boxes })).sent).toMatchObject([{ tool: "ai_connection_add", input: at }]);
    const { sent } = await run({ id: "a1b2c3d4", ...at, boxes });
    expect(sent.map((s) => [s.tool, s.input])).toEqual([["ai_connection_set", { connectionId: "a1b2c3d4", ...at }]]);
    expect((await run({ id: "a1b2c3d4", ...at, noKey: true, boxes })).sent.map((s) => s.input)).toEqual([{ connectionId: "a1b2c3d4", ...at, noKey: true }]);
  });

  it("is refused before it goes anywhere when it isn't one, without repeating it", async () => {
    const { out, sent } = await run({ ...at, key: `${KEY} and more`, boxes });
    expect(out.ok).toBe(false);
    expect(sent).toEqual([]);
    expect(JSON.stringify(out)).not.toContain(KEY);
  });
});

describe("a coding tool's flags and variables", () => {
  const VALUE = "http://made-up:hunter2@proxy.example:8080";
  const run = async (request: unknown) => {
    const parsed = parseRequest(IPC.toolOptionsSubmit, ["hub", request]);
    if (!parsed.ok) throw new Error(`refused at the IPC boundary: ${parsed.reason}`);
    const sent: Array<{ input: unknown; timeoutMs?: number | undefined }> = [];
    const out = await submitToolOptions(parsed.args[1], (_tool, input, timeoutMs) => {
      sent.push({ input, timeoutMs });
      return Promise.resolve({ ok: true, output: {} });
    });
    return { out, sent };
  };
  const boxes = [
    { machineId: "devbox", boxPubKey: rust.publicKey },
    { machineId: "buildbox", boxPubKey: rust.publicKey },
  ];

  it("go with each typed value sealed to every machine and a saved one left as it is, and wait out the start", async () => {
    await sodium.ready;
    const { sent } = await run({ tool: "codex", flags: "--no-alt-screen", variables: [{ name: "HTTPS_PROXY", value: VALUE }, { name: "KEPT" }], boxes });
    expect(sent).toMatchObject([{ input: { tool: "codex", flags: "--no-alt-screen" }, timeoutMs: TOOL_OPTIONS_TIMEOUT_MS }]);
    expect(JSON.stringify(sent)).not.toContain("hunter2");
    const { variables } = sent[0]?.input as { variables: Array<{ name: string; sealed?: Array<{ machineId: string; sealed: string }> }> };
    expect(variables[1]).toEqual({ name: "KEPT" });
    expect(variables[0]?.sealed?.map((s) => s.machineId)).toEqual(["devbox", "buildbox"]);
    for (const s of variables[0]?.sealed ?? []) expect(sodium.to_string(sodium.crypto_box_seal_open(bytes(s.sealed), bytes(rust.publicKey), bytes(rust.secretKey)))).toBe(VALUE);
  });

  it("are refused before they go anywhere when a value can't be one, without repeating it", async () => {
    for (const value of [`${VALUE}\nmore`, `${VALUE}${"x".repeat(4096)}`]) {
      const { out, sent } = await run({ tool: "codex", flags: "", variables: [{ name: "HTTPS_PROXY", value }], boxes });
      expect(out.ok).toBe(false);
      expect(sent).toEqual([]);
      expect(JSON.stringify(out)).not.toContain("hunter2");
    }
  });
});
