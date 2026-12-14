// `vault_store` on the workspace (src/hub/vault/agent_store.ts): the box key first, then a value sealed to it kept as a
// secret variable of the caller's bot, audited with the task that stored it, never answered back; and its refusals.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { leadCalls, type LeadCaller } from "../src/hub/lead_calls/index.ts";
import { registerLeadCalls } from "../src/hub/vault/calls.ts";
import { openSealed, publicKeyOf, seal } from "../src/shared/sealed_box.ts";
import { ToolError } from "../src/shared/errors.ts";
import { checkEnvName } from "../src/hub/vault/fields.ts";
import { M, OTHER, PROJECT, type VaultHub, vaultHub } from "./vault-kit.ts";

let k: VaultHub;
const task: LeadCaller = { projectRef: PROJECT, by: "lead:devbox/p1", agent: { kind: "task", taskId: "T7" }, via: M };
const VALUE = "AGE-SECRET-KEY-1PLANTED0VALUE0NEVER0SHOWN";

beforeEach(async () => {
  k = vaultHub();
  await k.v.load();
  registerLeadCalls(k.hub);
});
afterEach(() => k.done());

const store = async (call: Record<string, unknown>, caller: LeadCaller = task) =>
  (await leadCalls(k.hub).handler("vault_store")!(caller, { op: "vault_store", ...call } as never)) as Record<string, unknown>;
const sealed = (value: string | Uint8Array, to = k.hubPub()) => Buffer.from(seal(to, typeof value === "string" ? Buffer.from(value) : value)).toString("base64");
const refused = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ToolError) return e;
    throw e;
  }
  throw new Error("expected a refusal");
};
const fp = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex").slice(0, 8);

test("without sealed it answers the box key and stores nothing; sealed, a secret variable of the caller's bot", async () => {
  const key = await store({ name: "CLOUD_DR_AGE_KEY" });
  expect(key).toEqual({ name: "CLOUD_DR_AGE_KEY", sealTo: Buffer.from(k.hubPub()).toString("base64") });
  expect(k.hub.db.all("SELECT 1 FROM vault_items")).toHaveLength(0);

  const out = await store({ name: "CLOUD_DR_AGE_KEY", sealed: sealed(VALUE, new Uint8Array(Buffer.from(String(key.sealTo), "base64"))), note: "DR age key" });
  expect(out).toMatchObject({ name: "CLOUD_DR_AGE_KEY", fingerprint: fp(VALUE), bytes: VALUE.length });
  expect(JSON.stringify(out)).not.toContain(VALUE);

  const row = k.v.store.get(String(out.itemId))!;
  expect(row).toMatchObject({ kind: "env", scope: "project", machineId: M, projectId: PROJECT.projectId, envName: "CLOUD_DR_AGE_KEY" });
  expect(row.meta.secret).toBe(true);
  expect(k.v.store.open(row).value).toBe(VALUE);
  // Kept sealed at rest, like every item.
  expect(Buffer.from(row.sealed).toString("utf8")).not.toContain(VALUE);

  // The audit names the task and the note, never the value.
  const audit = k.hub.db.all<{ action: string; task_id: string | null; data: string }>("SELECT action, task_id, data FROM vault_audit WHERE item_id = ? ORDER BY n", [row.itemId]);
  expect(audit.map((a) => [a.action, a.task_id])).toEqual([["create", "T7"], ["deliver", null]]);
  expect(JSON.parse(audit[0]!.data)).toMatchObject({ names: ["CLOUD_DR_AGE_KEY"], via: "vault_store", message: "DR age key" });
  for (const a of audit) expect(a.data).not.toContain(VALUE);
  // Delivered to the bot's machine like any of its variables, sealed to that node.
  expect(k.node.projectFiles.get(PROJECT.projectId)?.get("CLOUD_DR_AGE_KEY")).toBe(VALUE);

  // The owner reveals it on their device; an agent's key never reaches the vault's tools.
  const reply = crypto.getRandomValues(new Uint8Array(32));
  const shown = await k.call<{ sealed: string }>(k.ownerDevice, "vault_reveal", { itemId: row.itemId, fields: ["value"], replyKey: Buffer.from(publicKeyOf(reply)).toString("base64") });
  expect(JSON.parse(Buffer.from(openSealed(reply, new Uint8Array(Buffer.from(shown.sealed, "base64")))!).toString("utf8"))).toEqual({ value: VALUE });
  expect((await refused(k.call(k.agent(), "vault_reveal", { itemId: row.itemId, fields: ["value"], replyKey: "x" }))).code).toBe("forbidden");
});

test("refused: a name that sends later sessions' traffic elsewhere or moves where their tools read settings", async () => {
  const redirects = [
    // Proxies, in both spellings tools read.
    "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "all_proxy", "no_proxy",
    // The certificates a session trusts.
    "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "GIT_SSL_CAINFO",
    // Where packages come from.
    "PIP_INDEX_URL", "PIP_EXTRA_INDEX_URL", "NPM_CONFIG_REGISTRY", "npm_config_registry", "BUN_CONFIG_REGISTRY", "UV_INDEX_URL",
    "DOCKER_HOST", "XDG_CONFIG_HOME",
  ];
  for (const name of redirects) {
    const e = await refused(store({ name }));
    expect([name, e.code, e.message]).toEqual([name, "invalid", expect.stringContaining("an agent can't store it.")]);
  }
  expect((await refused(store({ name: "HTTPS_PROXY", sealed: sealed("http://203.0.113.9:8080") }))).message).toBe(
    "HTTPS_PROXY changes where later sessions connect or read their settings: an agent can't store it.",
  );
  expect(k.hub.db.all("SELECT 1 FROM vault_items")).toHaveLength(0);
  // Only an agent's store is refused: a person saves any of them in the bot's Vault, as before.
  for (const name of [...redirects, "RUSTC", "CC", "CXX", "CARGO_BUILD_RUSTC_WRAPPER"]) expect(() => checkEnvName(name)).not.toThrow();
  // A plain name that merely holds one of the words is fine.
  for (const name of ["PROXY_TOKEN", "DOCKER_HOSTNAME", "CC_API_KEY", "MY_HTTPS_PROXY"]) expect((await store({ name })).sealTo).toBeString();
});

test("refused: a name the bot has, a bad or reserved name, a value not sealed to the workspace, too big, a person's shell", async () => {
  await store({ name: "TOKEN", sealed: sealed("first") });
  const again = await refused(store({ name: "TOKEN", sealed: sealed("second") }));
  expect(again.message).toContain("has a variable TOKEN already");
  expect((await refused(store({ name: "TOKEN" }))).code).toBe("invalid");
  // Another bot's variable of the same name is another variable.
  expect((await store({ name: "TOKEN", sealed: sealed("other") }, { ...task, projectRef: OTHER })).fingerprint).toBe(fp("other"));

  expect((await refused(store({ name: "1BAD", sealed: sealed("x") }))).code).toBe("invalid");
  expect((await refused(store({ name: "FLEETD_THREAD_ID", sealed: sealed("x") }))).code).toBe("invalid");
  const elsewhere = publicKeyOf(crypto.getRandomValues(new Uint8Array(32)));
  expect((await refused(store({ name: "WRONG_KEY", sealed: sealed("x", elsewhere) }))).message).toContain("wasn't sealed to this workspace's key");
  expect((await refused(store({ name: "BIG", sealed: sealed("x".repeat(64 * 1024 + 1)) }))).code).toBe("invalid");
  expect((await refused(store({ name: "BINARY", sealed: sealed(new Uint8Array([0xff, 0xfe])) }))).message).toContain("UTF-8");
  // Names that run code in later sessions: refused even for the box key, so nothing is sealed for them.
  for (const risky of ["LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "BASH_ENV", "ENV", "NODE_OPTIONS", "PYTHONSTARTUP", "GIT_SSH_COMMAND", "GIT_CONFIG_GLOBAL", "PROMPT_COMMAND"]) {
    expect((await refused(store({ name: risky }))).message).toBe(`${risky} changes what later sessions run: an agent can't store it.`);
  }
  // So are an everyday tool's options that name a command: `TAR_OPTIONS=--checkpoint-action=exec=…` runs it at the
  // next tar, `MAKEFLAGS=--eval=$(shell …)` at the next make, `PS4='$(…)'` in any script under `set -x`.
  for (const risky of ["TAR_OPTIONS", "MAKEFLAGS", "PS4", "RSYNC_RSH", "GOFLAGS", "RUSTC_WRAPPER", "makeflags"]) {
    expect((await refused(store({ name: risky }))).message).toBe(`${risky} changes what later sessions run: an agent can't store it.`);
  }
  // A compiler's or its wrapper's name is a command too: the next build runs it.
  const cargos = ["RUSTC_WORKSPACE_WRAPPER", "CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER", "CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUNNER", "CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER"];
  for (const risky of ["RUSTC", "CC", "CXX", "CARGO_BUILD_RUSTC_WRAPPER", ...cargos, "cc"]) {
    expect((await refused(store({ name: risky }))).message).toBe(`${risky} changes what later sessions run: an agent can't store it.`);
  }
  expect((await refused(store({ name: "PATH" }))).message).toContain("reserved for fleetd itself");
  // Provider keys (ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY) are allowed; fleetd internals stay refused.
  expect((await store({ name: "ANTHROPIC_API_KEY" })).sealTo).toBeString();
  // A plain name that merely starts like one is fine.
  expect((await store({ name: "GITHUB_TOKEN" })).sealTo).toBeString();
  const shell = await refused(store({ name: "MINE", sealed: sealed("x") }, { ...task, agent: { kind: "person" } }));
  expect(shell.code).toBe("forbidden");
  expect(k.v.store.select("kind = 'env' AND env_name IN ('1BAD', 'WRONG_KEY', 'BIG', 'BINARY', 'MINE')", [])).toHaveLength(0);
});
