// Per-person sign-ins live only in <node home>/model-accounts/<provider>/<person id>/.
// The workspace renews ChatGPT on one machine and reseals it to the others; Codex sessions
// receive only the current access token (runner/codex_auth.ts). Google uses its own home.
import type { GrokSignin } from "../../shared/sessions.ts";
import { existsSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { mkdirPrivate } from "../config.ts";
import type { NodeBoxKey } from "../identity.ts";
import * as agy from "../runner/antigravity.ts";
import * as codex from "../runner/codex_auth.ts";
import * as grok from "../runner/grok_spec.ts";
import { cancelGrok, grokLogin, renewGrok } from "../runner/grok_login.ts";
import { Logins } from "../runner/login.ts";
import { fingerprintOf, inOrder, writeKept } from "../secrets/files.ts";
import type { Env } from "../util.ts";
import type { Fetcher } from "../sandbox/tailnet_fetch.ts";
import { opened, resealTo } from "./accounts.ts";
import { invalid } from "./refusal.ts";

const DIR = "model-accounts";
/** Where agy keeps its sign-in in its home. */
const AGY_SIGNIN = join("antigravity-cli", "antigravity-oauth-token");
const PERSON = /^p_[a-z2-7]{8}(\.[0-9a-f]{32})?$/;
const PROVIDERS = ["google", "openai", "xai"];

/** A person's folder for `provider`; refuses a provider this node doesn't run or an id that is no person's. */
export function personDir(home: string, provider: string, personId: string): string {
  if (!PROVIDERS.includes(provider)) throw invalid(`this node signs no ${provider} in`);
  if (!PERSON.test(personId)) throw invalid(`${personId} is no person's id`);
  return join(home, DIR, provider, personId);
}

/** The folder's provider: its parent's name. */
const providerOfDir = (dir: string) => basename(dirname(dir));
const signinFile = (dir: string) => join(dir, providerOfDir(dir) === "xai" ? grok.SIGNIN_FILE : providerOfDir(dir) === "openai" ? codex.SIGNIN_FILE : AGY_SIGNIN);
const shown = (personId: string, provider = "google") => `${personId}'s ${provider === "xai" ? "Grok Build" : provider === "openai" ? "ChatGPT" : "Google"} sign-in`;

/** The sign-in the provider's agent keeps in `dir`, if any: one line of JSON. */
function readSignin(dir: string): string | undefined {
  const file = signinFile(dir);
  if (!existsSync(file)) return undefined;
  const text = readFileSync(file, "utf8").trim();
  return providerOfDir(dir) === "xai" ? grok.signinText(text) : text || undefined;
}

/** Under `inOrder(dir)`, as every change of the folder's sign-in: what it was decided on is still held as it is kept. */
async function saveSignin(dir: string, text: string): Promise<void> {
  await writeKept(signinFile(dir), text);
  if (providerOfDir(dir) === "xai") await writeKept(join(dir, grok.ACCESS_FILE), grok.signinAccess(text));
}

/** What tells one sign-in from another: its refresh token. agy keeps it across the access tokens it refreshes; ChatGPT
 * changes it at each renewal, so a renewed ChatGPT sign-in is a new one the other machines are brought. */
export function signinFingerprint(text: string | undefined, provider = "google"): string | undefined {
  if (text === undefined) return undefined;
  if (provider === "xai") return grok.isSignin(text) ? fingerprintOf(grok.signinIdentity(text)) : undefined;
  if (provider === "openai") {
    const refresh = codex.isSignin(text) ? (JSON.parse(text) as { refresh_token: string }).refresh_token : undefined;
    return refresh ? fingerprintOf(refresh) : undefined;
  }
  try {
    const refresh = (JSON.parse(text) as { token?: { refresh_token?: unknown } }).token?.refresh_token;
    return typeof refresh === "string" && refresh ? fingerprintOf(refresh) : undefined;
  } catch {
    return undefined;
  }
}

/** One waiting sign-in per person: two people sign in at once, each with their own code. */
const logins = new Map<string, Logins>();
const loginsOf = (key: string) => logins.get(key) ?? (logins.set(key, new Logins()), logins.get(key)!);

/**
 * `model_signin`: without `code`, the provider's sign-in started anew in the person's folder and its URL, even over one
 * kept there; with `code`, that sign-in finished. Answers the plan and the fingerprint once signed in. ChatGPT's
 * `code` is the address the person's browser ended on (a loopback address that doesn't load), validated against the
 * sign-in waiting on this machine.
 */
export async function modelSignin(
  home: string,
  env: Env,
  provider: string,
  personId: string,
  code: string | undefined,
  fetcher: Fetcher = fetch,
): Promise<{ loginUrl?: string; signedIn?: string; fingerprint?: string }> {
  const dir = personDir(home, provider, personId);
  if (provider === "xai" && code === "cancel") {
    cancelGrok(dir);
    return {};
  }
  mkdirPrivate(dir);
  if (provider === "xai") {
    const result = await grokLogin(dir, env, code);
    if ("loginUrl" in result) return result;
    await inOrder(dir, () => saveSignin(dir, result.text));
    return { signedIn: "Grok Build", fingerprint: signinFingerprint(result.text, provider) };
  }
  if (provider === "openai") return chatgptSignin(dir, code, fetcher);
  const binary = await agy.ensure();
  const login = loginsOf(`${provider}/${personId}`);
  const signedIn = async () => {
    const plan = await agy.signedIn(binary, env, dir);
    const fingerprint = signinFingerprint(readSignin(dir));
    return plan !== undefined && fingerprint !== undefined ? { signedIn: plan, fingerprint } : undefined;
  };
  if (code !== undefined) {
    const said = await login.finish(code);
    const now = await signedIn();
    if (!now) throw new Error(`${said}; but Antigravity still reports no sign-in`);
    return now;
  }
  // Always a new sign-in, even over one kept here, as ChatGPT's: the person asked for it, to sign in again or with
  // another account. The one kept stays until this one ends.
  return { loginUrl: await login.start(agy.loginArgv(binary, dir), agy.loginEnv(env)) };
}

// Key by the full directory, not just a person's id: two workspaces can use the same id.
const pending = new Map<string, ReturnType<typeof codex.startChatgptLogin> & { expires: number; finishing: boolean }>();

async function chatgptSignin(dir: string, code: string | undefined, fetcher: Fetcher) {
  if (code === undefined) {
    const login = codex.startChatgptLogin();
    pending.set(dir, { ...login, expires: Date.now() + 600_000, finishing: false });
    return { loginUrl: login.loginUrl };
  }
  const login = pending.get(dir);
  if (!login || login.finishing || login.expires <= Date.now()) throw invalid("No ChatGPT sign-in is waiting. Press Sign in with ChatGPT again.");
  login.finishing = true;
  try {
    const text = await codex.finishChatgptLogin(login, code, fetcher);
    await inOrder(dir, async () => {
      if (pending.get(dir) !== login) throw invalid("That ChatGPT sign-in was cancelled.");
      await saveSignin(dir, text);
    });
    return { signedIn: codex.planOf(text), fingerprint: signinFingerprint(text, "openai") };
  } finally {
    if (pending.get(dir) === login) pending.delete(dir);
  }
}

/** `model_signin_secret`: the sign-in another machine sealed here, kept in the person's folder; forgotten without
 * `sealed`. Its fingerprint afterwards; none once forgotten. Off the event loop: the workspace sends it again at each
 * link. */
export async function applySignin(home: string, provider: string, personId: string, sealed: string | undefined, boxKey: NodeBoxKey | undefined): Promise<string | undefined> {
  const dir = personDir(home, provider, personId);
  if (sealed === undefined) {
    if (provider === "xai") cancelGrok(dir);
    pending.delete(dir);
    logins.get(`${provider}/${personId}`)?.end();
    await inOrder(dir, () => rm(dir, { recursive: true, force: true }));
    return undefined;
  }
  const text = opened(sealed, shown(personId, provider), boxKey, provider === "google" ? undefined : 64);
  const fingerprint = signinFingerprint(text, provider);
  if (fingerprint === undefined) throw invalid(`${shown(personId, provider)} is not one ${provider === "xai" ? "Grok Build" : provider === "openai" ? "Codex" : "agy"} keeps`);
  return inOrder(dir, async () => {
    // An older copy of the ChatGPT sign-in held here never replaces the newer: its renewal token may be spent already.
    const held = provider === "openai" ? readSignin(dir) : undefined;
    if (held !== undefined && newer(held, text)) return signinFingerprint(held, provider);
    await saveSignin(dir, text);
    return fingerprint;
  });
}

/** Whether ChatGPT sign-in `a` is the same account's as `b`, renewed later. */
const newer = (a: string, b: string) => codex.accountOf(a) !== undefined && codex.accountOf(a) === codex.accountOf(b) && (codex.expiresAt(a) ?? 0) > (codex.expiresAt(b) ?? 0);

/** Snapshot under the writer's lock, then let renewal proceed while the list is in flight. */
export async function grokModels(home: string, signin: GrokSignin, fetcher: Fetcher = fetch) {
  try {
    const dir = personDir(home, "xai", signin.personId);
    const access = await inOrder(dir, async () => {
      const text = readSignin(dir);
      return text && signinFingerprint(text, "xai") === signin.fingerprint ? grok.signinAccess(text) : undefined;
    });
    if (access) return await grok.grokBeta(access, Date.now(), fetcher);
  } catch {
    return undefined;
  }
}

type State = { fingerprint?: string; expiresAtMs?: number; renewed?: true };
const renewals = new Map<string, Promise<State>>();

/** Read the copy held here or, if elected by the workspace, spend its refresh grant once.
 * Overlapping calls on this node share the exchange, never a scratch copy of the sign-in. */
export async function renewSignin(home: string, env: Env, provider: string, personId: string, renew: boolean, fetcher: Fetcher = fetch): Promise<State> {
  if (provider !== "openai" && provider !== "xai") throw invalid(`the workspace does not renew ${provider} sign-ins`);
  const dir = personDir(home, provider, personId);
  const state = (t: string | undefined): State => t === undefined ? {} : {
    fingerprint: signinFingerprint(t, provider), expiresAtMs: provider === "xai" ? grok.signinExpiresAt(t) ?? 0 : codex.expiresAt(t),
  };
  const text = await inOrder(dir, async () => readSignin(dir));
  if (text === undefined || !signinFingerprint(text, provider)) return {};
  // A restarted hub may ask for the outcome while the earlier exchange is still in flight.
  const running = renewals.get(dir);
  if (running) return running;
  if (!renew) return state(text);
  const refresh = provider === "xai" ? renewGrok(dir, env, text) : codex.refreshChatgpt(text, fetcher);
  const exchange = refresh.then((renewed) =>
    inOrder(dir, async (): Promise<State> => {
      // Sign-out, a replacement sign-in, or a newer copy arriving during the exchange wins.
      const current = readSignin(dir);
      if (current !== text || renewed === text) return state(current);
      await saveSignin(dir, renewed);
      return { ...state(renewed), renewed: true };
    }),
  );
  renewals.set(dir, exchange);
  try {
    return await exchange;
  } finally {
    renewals.delete(dir);
  }
}

/** `model_signin_reseal`: the person's sign-in sealed to another machine's box key; none when this machine holds none. */
export const resealSignin = (home: string, provider: string, personId: string, to: string): string | undefined =>
  resealTo(readSignin(personDir(home, provider, personId)), to, shown(personId, provider));

/** The person's sign-in for `provider` held here, as its provider's agent keeps it; none when this machine holds none. */
export const signinOf = (home: string, provider: string, personId: string): string | undefined => readSignin(personDir(home, provider, personId));

/** Whether this machine holds the person's sign-in for `provider`. */
export const holdsSignin = (home: string, provider: string, personId: string): boolean => readSignin(personDir(home, provider, personId)) !== undefined;

/** The folder a session on the person's sign-in runs with; throws when this machine holds none, so it never runs on
 * the machine's own sign-in instead. */
export function signinDirFor(home: string, provider: string, personId: string): string {
  const dir = personDir(home, provider, personId);
  if (readSignin(dir) === undefined) throw new Error(`this machine holds no ${shown(personId, provider)}: sign in again in Settings while it is online`);
  return dir;
}
