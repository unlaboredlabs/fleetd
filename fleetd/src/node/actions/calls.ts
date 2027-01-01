// The session calls the node answers outside its sessions: MCP
// servers' secrets and their Test, Claude accounts and the hub's model list, 1Password tokens, their Test and cards,
// a project's sign-ins, repo clones and `gh repo list`, the landed log, a checkout's skills and an agent's images. The
// session service hands each here (sessions/index.ts); a refusal is a CallRefusal.
import type { SessionCall, SessionOutput } from "../../shared/sessions.ts";
import type { NodeBoxKey } from "../identity.ts";
import { Masker } from "../mask.ts";
import { inspect } from "../repos/index.ts";
import { isGitToken } from "../repos/github.ts";
import { readConfig } from "../config.ts";
import { adopt } from "../secrets/adopt.ts";
import { exportable, HARNESS_AUTH_VARS, projectSecrets, projectVars } from "../secrets/env.ts";
import { seal } from "../../shared/sealed_box.ts";
import { NO_HTTPS } from "../../shared/model_endpoint.ts";
import type { ClaudeAccount, VaultImportCandidate, VaultImportError } from "../../shared/contracts.ts";
import type { VaultImportRead } from "../../shared/sessions.ts";
import { homeDir, type Env } from "../util.ts";
import type { NodeFrame } from "../wire.ts";
import { API_KEY_ENV, applyAccount, applyGeminiKey, applyOpenaiKey, applyXaiKey, keyFileOf, BASE_URL_ENV, EndpointRefused, endpointSilent, envFor, geminiKey, openaiKey, OAUTH_TOKEN_ENV, opened, providerModels, putOn, resealAccount, resealTo, tryAccount, tryAccountApi, tryGeminiKey, tryOpenaiKey } from "./accounts.ts";
import { testModel } from "./model_test.ts";
import { ghRepoList, repoClone } from "./clone.ts";
import { commitDiff } from "./commit_diff.ts";
import { applyConnectionKey, connectionKey, connectionShown, testConnection } from "./connections.ts";
import { endpointFetch } from "./endpoint_fetch.ts";
import { applyToolOptions, applyToolVariable, toolVariable, toolVariableShown, tryToolOptions } from "./tool_options.ts";
import { landedLog } from "./landed.ts";
import { applySignin, grokModels, modelSignin, renewSignin, resealSignin } from "./model_signin.ts";
import { claudeSignin } from "./claude_signin.ts";
import { applySecrets, MissingSecrets, resolve } from "./mcp.ts";
import { resealBotSecrets } from "./bot_reseal.ts";
import { probe } from "./mcp_probe.ts";
import { routeFetch, viaHub } from "./mcp_tailnet.ts";
import { spawnGroup } from "./mcp_spawn.ts";
import { applyToken, importedFields, importKind, OnePassword, readToken, TOKEN_ENV } from "./onepassword.ts";
import { CallRefusal, invalid, notFound } from "./refusal.ts";
import { repoSkills } from "./skills.ts";
import { hostDir, isRunner, placeAt } from "../place/index.ts";
import { hostedHint, privateByName } from "../place/endpoint.ts";
import { nodeTailnet } from "../sandbox/tailnet.ts";
import type { Fetcher } from "../sandbox/tailnet_fetch.ts";
import { VERSION } from "../../shared/version.ts";
import { dirname } from "node:path";
import { downloadPath } from "../browser/downloads.ts";
import { readImage } from "./image.ts";

/** What these calls need of the node: its home and box key, its claude, and the session service's lookups. */
export type CallContext = {
  home: string;
  boxKey?: NodeBoxKey;
  claudeBin: string;
  /** Its claude, installed first where there is none. */
  claude(): Promise<string>;
  /** The project's folder; throws not_found for a project this machine doesn't have. */
  projectRoot(projectId: string): string;
  /** The working directory this node started a session in. */
  sessionCwd(sessionId: string): string | undefined;
  /** Its own scratch dir ($TMPDIR), where a chat file may be too. */
  sessionScratch?(sessionId: string): string | undefined;
  /** What every claude the node starts gets. */
  runnerEnv(): Env;
  /** A frame on the link that is up, if any. */
  send(frame: NodeFrame): void;
  /** The Claude account the node holds changed: the runner is probed again before the call answers, so the workspace
   * hears what its runner says now first (a login Claude refused on the old key is usable on the new one). */
  accountChanged?(): Promise<unknown>;
};

export const OPS = [
  "mcp_secrets",
  "mcp_test",
  "claude_account_secret",
  "gemini_key",
  "claude_account_reseal",
  "gemini_key_reseal",
  "gemini_key_test",
  "openai_key",
  "openai_key_reseal",
  "openai_key_test",
  "xai_key",
  "xai_key_reseal",
  "xai_key_test",
  "connection_key",
  "connection_key_reseal",
  "connection_probe",
  "tool_options",
  "tool_variable",
  "tool_variable_reseal",
  "tool_try",
  "onepassword_token_reseal",
  "model_signin",
  "claude_signin",
  "model_signin_secret",
  "model_signin_reseal",
  "model_signin_renew",
  "bot_secrets_reseal",
  "claude_account_test",
  "onepassword_token",
  "onepassword_test",
  "onepassword_cards",
  "claude_models",
  "model_test",
  "repo_clone",
  "gh_repo_list",
  "landed_log",
  "commit_diff",
  "skills_list",
  "read_image",
  "read_download",
  "vault_adopt",
  "vault_import_search",
  "vault_import_read",
] as const;
export type CallOp = (typeof OPS)[number];
export const handles = (op: string): op is CallOp => (OPS as readonly string[]).includes(op);

/** A website's host, as the vault keeps sites: `https://shop.example.com/login` is `shop.example.com`. */
const siteHost = (url: string) => {
  try {
    return new URL(url.includes("://") ? url : `https://${url}`).hostname.toLowerCase() || undefined;
  } catch {
    return undefined;
  }
};

/** What to do about an endpoint `url` the Test didn't reach: the hosted side's words on the runner, else this machine's
 * for one that isn't on the internet; none for the rest. */
async function silentHint(url: string): Promise<string | undefined> {
  if (isRunner()) return hostedHint(url, nodeTailnet()?.on === true);
  return privateByName(url) ? "check that it runs and that this machine reaches it" : undefined;
}

const NO_TOKEN = "this machine holds no 1Password token of yours: save it again while it is online";

/** Any failure as an `invalid` refusal, as the Rust node's `map_err(invalid)`. */
async function asInvalid<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof CallRefusal) throw error;
    throw invalid((error as Error).message);
  }
}

/** The workspace's token a `repo_clone`, a `commit_diff` or a `cmd_check` carries for the repo's host (GitHub's, or an installation token of GitCafe or
 * Origin), opened; undefined only when it carries none. */
export function hostToken(sealed: string | undefined, boxKey: NodeBoxKey | undefined): string | undefined {
  if (sealed === undefined) return undefined;
  let token: string;
  try {
    token = opened(sealed, "the workspace's GitHub token", boxKey);
  } catch {
    throw invalid("This machine couldn't open the workspace's GitHub token. Update fleetd, relink this machine and retry.");
  }
  if (!isGitToken(token)) throw invalid("This machine didn't recognize the GitHub App token. Update fleetd on this machine and retry.");
  return token;
}

/** The 1Password helper's answer with the token masked out of any error: the helper may echo what it was given. */
async function withToken<T>(home: string, token: string, ask: (op: OnePassword) => Promise<T>): Promise<{ ok: T } | { error: string }> {
  const helper = new OnePassword(home, token);
  try {
    return { ok: await ask(helper) };
  } catch (error) {
    return { error: new Masker([[TOKEN_ENV, token]]).text((error as Error).message) };
  } finally {
    helper.close();
  }
}

/** The project's own secret OP_SERVICE_ACCOUNT_TOKEN, which wins over the person's, as it does for fills. */
function projectToken(home: string, projectId: string): string | undefined {
  const secrets = new Set(projectSecrets(home, projectId));
  return projectVars(home, projectId).find(([name, value]) => name === TOKEN_ENV && secrets.has(value))?.[1];
}

/** A workspace key or subscription token tried before it is saved (`claude_account_test` with `trial`): its endpoint
 * lists one model for it, and for a workspace key one message of one token tells a key with no credit (`tryAccountApi`).
 * `refused` when the endpoint refused the key or token itself (401 or 403); any other failure (no answer, a gateway with
 * no model list, no credit) says nothing against saving it. Kept nowhere. */
async function trialAccount(account: ClaudeAccount, sealed: string, endpoint: string | undefined, boxKey: NodeBoxKey | undefined): Promise<SessionOutput> {
  const isHub = account.kind === "hub";
  const varName = isHub ? API_KEY_ENV : OAUTH_TOKEN_ENV;
  let value: string;
  try {
    value = opened(sealed, isHub ? "the workspace's API key" : `${account.personId}'s subscription`, boxKey);
  } catch (error) {
    return { kind: "claude_account_tested", ok: false, error: (error as Error).message };
  }
  const via = endpoint === undefined ? fetch : endpointFetch(endpoint).fetcher;
  const env: Env = { [varName]: value, ...(endpoint === undefined ? {} : { [BASE_URL_ENV]: endpoint }) };
  try {
    await tryAccountApi(env, via);
    return { kind: "claude_account_tested", ok: true };
  } catch (error) {
    const refused = error instanceof EndpointRefused && (error.status === 401 || error.status === 403);
    return { kind: "claude_account_tested", ok: false, error: new Masker([[varName, value]]).text((error as Error).message), ...(refused ? { refused } : {}) };
  }
}

export async function nodeCall(ctx: CallContext, call: Extract<SessionCall, { op: CallOp }>): Promise<SessionOutput> {
  const home = ctx.home;
  switch (call.op) {
    case "mcp_secrets": {
      if (call.scope.kind === "project") ctx.projectRoot(call.scope.projectId);
      const { scope, server } = call;
      return { kind: "mcp_secrets", secrets: await asInvalid(() => applySecrets(home, scope, server, call.set ?? [], call.keep ?? [], ctx.boxKey)) };
    }
    case "mcp_test": {
      const env = ctx.runnerEnv();
      for (const k of HARNESS_AUTH_VARS) delete env[k];
      let cwd = homeDir();
      if (call.projectId) {
        cwd = ctx.projectRoot(call.projectId);
        for (const [k, v] of projectVars(home, call.projectId)) if (exportable(k) && !(k in env)) env[k] = v;
      }
      try {
        // A tailnet server from a machine that isn't on the tailnet: through the hub's Tailscale route, as its agents reach it.
        const routed = call.server.tailnet === true && call.server.transport.type !== "stdio" && viaHub();
        if (routed && call.server.transport.type === "sse") {
          return { kind: "mcp_tested", tools: [], error: "an SSE server on the tailnet is reached only from a machine on it: put this machine on the tailnet" };
        }
        return { kind: "mcp_tested", ...(await probe(resolve(home, call.server), { fetch: routed ? routeFetch() : fetch, spawn: spawnGroup, cwd, env, version: VERSION })) };
      } catch (error) {
        if (!(error instanceof MissingSecrets)) throw error;
        return { kind: "mcp_tested", tools: [], error: `this machine doesn't hold its ${error.message}: save the server again` };
      }
    }
    case "claude_account_secret": {
      const fingerprint = await asInvalid(() => applyAccount(home, call.account, call.set, ctx.boxKey));
      await ctx.accountChanged?.().catch(() => {});
      return { kind: "claude_account_saved", ...(fingerprint ? { fingerprint } : {}) };
    }
    case "gemini_key": {
      const fingerprint = await asInvalid(() => applyGeminiKey(home, call.set, ctx.boxKey));
      return { kind: "gemini_key_saved", ...(fingerprint ? { fingerprint } : {}) };
    }
    case "openai_key": {
      const fingerprint = await asInvalid(() => applyOpenaiKey(home, call.set, ctx.boxKey));
      return { kind: "openai_key_saved", ...(fingerprint ? { fingerprint } : {}) };
    }
    case "openai_key_reseal": {
      const sealed = await asInvalid(() => resealTo(openaiKey(home), call.to, "the workspace's OpenAI key"));
      return { kind: "secret_resealed", ...(sealed ? { sealed } : {}) };
    }
    case "xai_key": {
      const fingerprint = await asInvalid(() => applyXaiKey(home, call.set, ctx.boxKey));
      return { kind: "xai_key_saved", ...(fingerprint ? { fingerprint } : {}) };
    }
    case "xai_key_reseal": {
      const sealed = await asInvalid(() => resealTo(keyFileOf(home, "xai")?.value, call.to, "the workspace's xAI key"));
      return { kind: "secret_resealed", ...(sealed ? { sealed } : {}) };
    }
    case "connection_key": {
      const fingerprint = await asInvalid(() => applyConnectionKey(home, call.connectionId, call.set, ctx.boxKey));
      return { kind: "connection_key_saved", ...(fingerprint ? { fingerprint } : {}) };
    }
    case "connection_key_reseal": {
      const sealed = await asInvalid(() => resealTo(connectionKey(home, call.connectionId)?.value, call.to, connectionShown(call.connectionId)));
      return { kind: "secret_resealed", ...(sealed ? { sealed } : {}) };
    }
    case "connection_probe": {
      const key = await asInvalid(() => (call.trial ? opened(call.trial.sealed, "the endpoint's key", ctx.boxKey) : call.connectionId === undefined ? undefined : connectionKey(home, call.connectionId)?.value));
      return { kind: "connection_probed", ...(await testConnection(call.address, key, call.model)) };
    }
    case "tool_options": {
      await asInvalid(() => applyToolOptions(home, call.tools));
      return { kind: "tool_options_saved" };
    }
    case "tool_variable": {
      const fingerprint = await asInvalid(() => applyToolVariable(home, call.tool, call.name, call.set, ctx.boxKey));
      return { kind: "tool_variable_saved", ...(fingerprint ? { fingerprint } : {}) };
    }
    case "tool_variable_reseal": {
      const sealed = await asInvalid(() => resealTo(toolVariable(home, call.tool, call.name), call.to, toolVariableShown(call.tool, call.name)));
      return { kind: "secret_resealed", ...(sealed ? { sealed } : {}) };
    }
    case "tool_try": {
      const tried = await tryToolOptions({ home, boxKey: ctx.boxKey, claudeBin: ctx.claudeBin, env: ctx.runnerEnv() }, call).catch((error: Error) => {
        throw invalid(error.message);
      });
      return { kind: "tool_tried", ...tried };
    }
    case "xai_key_test":
    case "openai_key_test": {
      try {
        if (call.op === "xai_key_test") await providerModels(home, "xai");
        else await tryOpenaiKey(home);
        return { kind: "claude_account_tested", ok: true };
      } catch (error) {
        const refused = error instanceof EndpointRefused && [400, 401, 403].includes(error.status);
        return { kind: "claude_account_tested", ok: false, error: (error as Error).message, ...(refused ? { refused } : {}) };
      }
    }
    case "claude_account_reseal": {
      const sealed = await asInvalid(() => resealAccount(home, call.account, call.to));
      return { kind: "claude_account_resealed", ...(sealed ? { sealed } : {}) };
    }
    case "gemini_key_reseal": {
      const sealed = await asInvalid(() => resealTo(geminiKey(home), call.to, "the team's Gemini key"));
      return { kind: "secret_resealed", ...(sealed ? { sealed } : {}) };
    }
    case "onepassword_token_reseal": {
      const sealed = await asInvalid(() => resealTo(readToken(home, call.personId), call.to, "the 1Password token"));
      return { kind: "secret_resealed", ...(sealed ? { sealed } : {}) };
    }
    case "model_signin": {
      try {
        const out = await modelSignin(home, ctx.runnerEnv(), call.provider, call.personId, call.code?.trim() || undefined);
        return { kind: "model_signin", ...out };
      } catch (error) {
        if (error instanceof CallRefusal) throw error;
        throw invalid((error as Error).message);
      }
    }
    case "claude_signin": {
      let out: { loginUrl?: string; fingerprint?: string };
      try {
        out = await claudeSignin(home, ctx.runnerEnv(), () => ctx.claude(), call.personId, call.code?.trim() || undefined);
      } catch (error) {
        if (error instanceof CallRefusal) throw error;
        throw invalid((error as Error).message);
      }
      if (out.fingerprint !== undefined) await ctx.accountChanged?.().catch(() => {});
      return { kind: "claude_signin", ...out };
    }
    case "model_signin_secret": {
      const fingerprint = await asInvalid(() => applySignin(home, call.provider, call.personId, call.set?.sealed, ctx.boxKey));
      return { kind: "model_signin_saved", ...(fingerprint ? { fingerprint } : {}) };
    }
    case "model_signin_reseal": {
      const sealed = await asInvalid(() => resealSignin(home, call.provider, call.personId, call.to));
      return { kind: "secret_resealed", ...(sealed ? { sealed } : {}) };
    }
    case "model_signin_renew": {
      try {
        return { kind: "model_signin_renewed", ...(await renewSignin(home, ctx.runnerEnv(), call.provider, call.personId, call.renew === true)) };
      } catch (error) {
        if (error instanceof CallRefusal) throw error;
        throw invalid((error as Error).message);
      }
    }
    case "bot_secrets_reseal": {
      // Only the workspace asks, over this node's signed link: a session call arrives no other way, and the agents'
      // Mac refuses it (link/tool_only.ts). The bot must be one this machine has.
      ctx.projectRoot(call.projectId);
      const { op: _, ...ask } = call;
      return { kind: "bot_secrets_resealed", ...resealBotSecrets(home, ask, ctx.boxKey) };
    }
    case "gemini_key_test": {
      try {
        await tryGeminiKey(home);
        return { kind: "claude_account_tested", ok: true };
      } catch (error) {
        const refused = error instanceof EndpointRefused && [400, 401, 403].includes(error.status);
        return { kind: "claude_account_tested", ok: false, error: (error as Error).message, ...(refused ? { refused } : {}) };
      }
    }
    case "claude_account_test": {
      if (call.trial?.sealed !== undefined) return trialAccount(call.account, call.trial.sealed, call.trial.endpoint, ctx.boxKey);
      const env = ctx.runnerEnv();
      let account: ReturnType<typeof envFor>;
      try {
        account = envFor(home, call.account);
      } catch (error) {
        return { kind: "claude_account_tested", ok: false, error: (error as Error).message };
      }
      putOn(env, account.vars);
      const endpoint = account.vars.find(([k]) => k === BASE_URL_ENV)?.[1];
      const via: { fetcher: Fetcher; ms?: number } = endpoint === undefined ? { fetcher: fetch } : endpointFetch(endpoint);
      const silent = endpoint === undefined ? undefined : await endpointSilent(endpoint, via.fetcher, via.ms);
      if (silent !== undefined) {
        // A TLS mismatch says what to change itself: no "check that it runs" after it.
        const hint = silent.startsWith(NO_HTTPS) ? undefined : await silentHint(endpoint!);
        return { kind: "claude_account_tested", ok: false, error: new Masker(account.secrets).text(hint ? `${silent}: ${hint}` : silent) };
      }
      try {
        // The hub's runner has no Claude Code of its own: its agents' is in their boxes.
        if (isRunner()) await tryAccountApi(account.vars.reduce<Env>((e, [k, v]) => ({ ...e, [k]: v }), {}), via.fetcher);
        else await tryAccount(ctx.claudeBin, env, account.vars);
        return { kind: "claude_account_tested", ok: true };
      } catch (error) {
        // claude may echo what it was given: the value never leaves the machine.
        return { kind: "claude_account_tested", ok: false, error: new Masker(account.secrets).text((error as Error).message) };
      }
    }
    case "onepassword_token": {
      const fingerprint = await asInvalid(() => applyToken(home, call.personId, call.sealed, ctx.boxKey));
      return { kind: "onepassword_saved", ...(fingerprint ? { fingerprint } : {}) };
    }
    case "onepassword_test": {
      let token: string | undefined;
      try {
        token = readToken(home, call.personId);
      } catch (error) {
        return { kind: "onepassword_tested", vaults: [], error: (error as Error).message };
      }
      if (token === undefined) return { kind: "onepassword_tested", vaults: [], error: NO_TOKEN };
      const said = await withToken(home, token, (op) => op.vaultNames());
      return "ok" in said ? { kind: "onepassword_tested", vaults: said.ok } : { kind: "onepassword_tested", vaults: [], error: said.error };
    }
    case "onepassword_cards": {
      let token: string | undefined;
      try {
        token = (call.projectId && projectToken(home, call.projectId)) || readToken(home, call.personId);
      } catch (error) {
        return { kind: "onepassword_carded", cards: [], error: (error as Error).message };
      }
      if (token === undefined) return { kind: "onepassword_carded", cards: [], error: NO_TOKEN };
      const said = await withToken(home, token, (op) => op.cards());
      return "ok" in said ? { kind: "onepassword_carded", cards: said.ok } : { kind: "onepassword_carded", cards: [], error: said.error };
    }
    case "vault_adopt": {
      let roots: string[];
      try {
        roots = readConfig(home)?.cmdRoots ?? [homeDir()];
      } catch {
        roots = [homeDir()];
      }
      const held = await asInvalid(() => adopt({ home, roots, machineId: "" }, call.to));
      return { kind: "vault_adopted", ...held };
    }
    case "vault_import_search": {
      let token: string | undefined;
      try {
        token = readToken(home, call.personId);
      } catch (error) {
        return { kind: "vault_import_found", items: [], error: (error as Error).message };
      }
      if (token === undefined) return { kind: "vault_import_found", items: [], error: NO_TOKEN };
      const said = await withToken(home, token, (op) => op.search(call.query));
      if (!("ok" in said)) return { kind: "vault_import_found", items: [], error: said.error };
      const items: VaultImportCandidate[] = [];
      for (const found of said.ok) {
        const kind = importKind(found.category);
        if (!kind || (call.kinds && !call.kinds.includes(kind))) continue;
        const sites = [...new Set((found.sites ?? []).map(siteHost).filter((h): h is string => h !== undefined))];
        items.push({ ref: found.ref, title: found.title, kind, vault: found.vault, ...(sites.length ? { sites } : {}) });
      }
      return { kind: "vault_import_found", items };
    }
    case "vault_import_read": {
      const to = Buffer.from(call.to, "base64");
      if (to.length !== 32) throw invalid("the workspace's box key is not 32 bytes");
      const refs = [...new Set(call.refs)];
      let token: string | undefined;
      try {
        token = readToken(home, call.personId);
      } catch (error) {
        return { kind: "vault_import_read", items: [], errors: refs.map((ref) => ({ ref, message: (error as Error).message })) };
      }
      if (token === undefined) return { kind: "vault_import_read", items: [], errors: refs.map((ref) => ({ ref, message: NO_TOKEN })) };
      const items: VaultImportRead[] = [];
      const errors: VaultImportError[] = [];
      const helper = new OnePassword(home, token);
      const masked = new Masker([[TOKEN_ENV, token]]);
      try {
        for (const ref of refs) {
          try {
            const read = await helper.read(ref);
            const kind = importKind(read.category);
            if (!kind) throw new Error(`${read.title} is not a login, card or identity item`);
            // Sealed to the hub at once: the fields are never kept, logged or sent in the clear.
            const plain = Buffer.from(JSON.stringify(importedFields(read)), "utf8");
            try {
              items.push({ ref, kind, sealed: Buffer.from(seal(to, plain)).toString("base64") });
            } finally {
              plain.fill(0);
            }
          } catch (error) {
            errors.push({ ref, message: masked.text((error as Error).message).slice(0, 500) });
          }
        }
      } finally {
        helper.close();
      }
      return { kind: "vault_import_read", items, errors };
    }
    case "claude_models":
      if (call.provider === "xai" && call.grokSignin) return { kind: "claude_models", models: [], grokBeta: await grokModels(home, call.grokSignin) };
      try {
        return { kind: "claude_models", models: await providerModels(home, call.provider ?? "claude") };
      } catch (error) {
        return { kind: "claude_models", models: [], error: (error as Error).message };
      }
    case "model_test":
      try {
        await testModel(home, call.provider, call.model, isRunner() ? undefined : { binary: ctx.claudeBin, env: ctx.runnerEnv() }, fetch, call.personId);
        return { kind: "model_test", ok: true };
      } catch (error) {
        return { kind: "model_test", ok: false, error: (error as Error).message };
      }
    case "repo_clone":
      await repoClone(call.addId, call.url, call.dest, (p) => ctx.send({ t: "clone_progress", ...p }), hostToken(call.token, ctx.boxKey), call.needsCommit);
      return { kind: "repo_facts", ...(await inspect(call.dest)) };
    case "gh_repo_list":
      return { kind: "gh_repos", ...(await ghRepoList()) };
    case "landed_log":
      return { kind: "landed_log", ...(await landedLog(ctx.projectRoot(call.projectId), call.branch, call.sinceMs, call.stopAt)) };
    case "commit_diff":
      return { kind: "commit_diff", diff: await commitDiff(ctx.projectRoot(call.projectId), call.sha, call.from, hostToken(call.token, ctx.boxKey)) };
    case "skills_list":
      return { kind: "skills", skills: repoSkills(ctx.projectRoot(call.projectId)) };
    case "read_image": {
      // The session's own working directory and scratch dir, as this node started it: never one the call names.
      const root = ctx.sessionCwd(call.sessionId);
      if (!root) throw notFound(`no session ${call.sessionId} on this machine`);
      let image;
      try {
        image = await placeAt(hostDir(ctx.home, call.sessionId)).read(root, call.path, call.offset ?? 0, !!call.file, ctx.sessionScratch?.(call.sessionId));
      } catch (error) {
        throw invalid((error as Error).message);
      }
      return { kind: "image", name: image.name, mime: image.mime, bytes: image.bytes, dataB64: image.piece.toString("base64") };
    }
    case "read_download": {
      // Only the session's own downloads folder, by a plain file name: never a path the call names.
      const path = downloadPath(ctx.home, call.sessionId, call.name);
      if (!path) throw invalid(`${call.name} is no download of screen ${call.sessionId}`);
      let file;
      try {
        file = await readImage(dirname(path), call.name, call.offset ?? 0, true);
      } catch (error) {
        throw invalid((error as Error).message);
      }
      return { kind: "image", name: file.name, mime: file.mime, bytes: file.bytes, dataB64: file.piece.toString("base64") };
    }
  }
}
