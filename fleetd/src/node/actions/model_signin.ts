// Each person's own sign-in to a model provider beside Claude (Google for Antigravity, OpenAI for fx.sh), as the
// workspace routes their work to it (src/hub/model_accounts): one folder each, `<node home>/model-accounts/<provider>/<person id>/`, 0700,
// which the provider's agent runs with as its home (`agy acp --gemini-dir <folder>`, fx's FX_HOME). `model_signin` signs the person
// in there from the app; `model_signin_reseal` seals the sign-in to another machine and `model_signin_secret` keeps one
// sealed here (or forgets it), so it spreads as a Claude subscription does. Errors name the person, never show a value.
//
// A ChatGPT sign-in is renewed every few days, and each renewal spends its renewal token: two machines renewing their
// copies would sign each other out. So only the workspace renews it, through one machine at a time, a day before it ends
// (`model_signin_renew`, hub/model_accounts/renew.ts), and brings the renewed one to the others at once; fx on those
// takes the file it finds renewed under it rather than renew its own (fx 0.0.18: "refresh skipped
// reason=saved_login_replaced"). A copy brought here never replaces a newer one of the same account.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { mkdirPrivate } from "../config.ts";
import type { NodeBoxKey } from "../identity.ts";
import * as agy from "../runner/antigravity.ts";
import * as fx from "../runner/fx.ts";
import { lastWords, Logins } from "../runner/login.ts";
import { fingerprintOf, writeAtomic } from "../secrets/files.ts";
import type { Env } from "../util.ts";
import { CATALOG } from "../../shared/ai_models.ts";
import { opened, resealTo } from "./accounts.ts";
import { invalid } from "./refusal.ts";

const DIR = "model-accounts";
/** Where agy keeps its sign-in in its home. */
const AGY_SIGNIN = join("antigravity-cli", "antigravity-oauth-token");
const PERSON = /^p_[a-z2-7]{8}$/;
const PROVIDERS = ["google", "openai"];

/** A person's folder for `provider`; refuses a provider this node doesn't run or an id that is no person's. */
export function personDir(home: string, provider: string, personId: string): string {
  if (!PROVIDERS.includes(provider)) throw invalid(`this node signs no ${provider} in`);
  if (!PERSON.test(personId)) throw invalid(`${personId} is no person's id`);
  return join(home, DIR, provider, personId);
}

/** The folder's provider: its parent's name. */
const providerOfDir = (dir: string) => basename(dirname(dir));
const signinFile = (dir: string) => join(dir, providerOfDir(dir) === "openai" ? fx.SIGNIN_FILE : AGY_SIGNIN);
const shown = (personId: string, provider = "google") => `${personId}'s ${provider === "openai" ? "ChatGPT" : "Google"} sign-in`;

/** The sign-in the provider's agent keeps in `dir`, if any: one line of JSON. */
function readSignin(dir: string): string | undefined {
  const file = signinFile(dir);
  if (!existsSync(file)) return undefined;
  const text = readFileSync(file, "utf8").trim();
  return text || undefined;
}

/** What tells one sign-in from another: its refresh token. agy keeps it across the access tokens it refreshes; fx
 * changes it at each renewal, so a renewed ChatGPT sign-in is a new one the other machines are brought. */
export function signinFingerprint(text: string | undefined, provider = "google"): string | undefined {
  if (text === undefined) return undefined;
  if (provider === "openai") {
    const refresh = fx.isSignin(text) && fx.accountOf(text) !== undefined ? (JSON.parse(text) as { refresh_token: string }).refresh_token : undefined;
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
 * `code` is the address the person's browser ended on (localhost:1455, which doesn't load there), given to fx's
 * sign-in waiting on this machine.
 */
export async function modelSignin(
  home: string,
  env: Env,
  provider: string,
  personId: string,
  code: string | undefined,
): Promise<{ loginUrl?: string; signedIn?: string; fingerprint?: string }> {
  const dir = personDir(home, provider, personId);
  mkdirPrivate(dir);
  if (provider === "openai") return chatgptSignin(dir, env, personId, code);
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

/** How long fx's sign-in has to save the sign-in once its callback came. */
const SAVE_WAIT_MS = 20_000;

/** fx's ChatGPT sign-in (`fx login codex`) in the person's own fx home. */
async function chatgptSignin(dir: string, env: Env, personId: string, code: string | undefined): Promise<{ loginUrl?: string; signedIn?: string; fingerprint?: string }> {
  const login = loginsOf(`openai/${personId}`);
  const signedIn = () => {
    const text = readSignin(dir);
    const fingerprint = signinFingerprint(text, "openai");
    return text !== undefined && fingerprint !== undefined ? { signedIn: fx.planOf(text), fingerprint } : undefined;
  };
  if (code !== undefined) {
    const callback = fx.callbackOf(code);
    if (callback === undefined) throw invalid("that isn't the address the sign-in ended on: paste the whole address from your browser's bar, starting http://localhost:1455/auth/callback");
    let answered: Response;
    try {
      answered = await fetch(callback, { signal: AbortSignal.timeout(SAVE_WAIT_MS) });
    } catch {
      login.end();
      throw new Error("no ChatGPT sign-in is waiting on this machine any more: press Sign in with ChatGPT again");
    }
    const until = Date.now() + SAVE_WAIT_MS;
    for (;;) {
      const words = await login.ended().catch((error: Error) => {
        throw new Error(`ChatGPT's sign-in failed: ${error.message.replace(/^.*? failed: /, "")}`);
      });
      if (words !== undefined) break;
      if (Date.now() >= until) {
        login.end();
        throw new Error(`fx didn't finish the ChatGPT sign-in (its page answered ${answered.status}): press Sign in with ChatGPT again`);
      }
    }
    const now = signedIn();
    if (!now) throw new Error("fx finished, but kept no ChatGPT sign-in: press Sign in with ChatGPT again");
    return now;
  }
  // Always a new sign-in, even over one kept here: fx keeps a sign-in whose renewal OpenAI refused, so one that only
  // reads well may be dead, and signing in again is how the person mends it. The one kept stays until this one ends.
  return { loginUrl: await login.start(fx.loginArgv(await fx.ensure()), fx.loginEnv(env, dir)) };
}

/** `model_signin_secret`: the sign-in another machine sealed here, kept in the person's folder; forgotten without
 * `sealed`. Its fingerprint afterwards; none once forgotten. */
export function applySignin(home: string, provider: string, personId: string, sealed: string | undefined, boxKey: NodeBoxKey | undefined): string | undefined {
  const dir = personDir(home, provider, personId);
  if (sealed === undefined) {
    logins.get(`${provider}/${personId}`)?.end();
    rmSync(dir, { recursive: true, force: true });
    return undefined;
  }
  const text = opened(sealed, shown(personId, provider), boxKey);
  const fingerprint = signinFingerprint(text, provider);
  if (fingerprint === undefined) throw invalid(`${shown(personId, provider)} is not one ${provider === "openai" ? "fx" : "agy"} keeps`);
  // An older copy of the ChatGPT sign-in held here never replaces the newer: its renewal token may be spent already.
  const held = provider === "openai" ? readSignin(dir) : undefined;
  if (held !== undefined && newer(held, text)) return signinFingerprint(held, provider);
  mkdirPrivate(join(signinFile(dir), ".."));
  writeAtomic(signinFile(dir), text);
  return fingerprint;
}

/** Whether ChatGPT sign-in `a` is the same account's as `b`, renewed later. */
const newer = (a: string, b: string) => fx.accountOf(a) !== undefined && fx.accountOf(a) === fx.accountOf(b) && (fx.expiresAt(a) ?? 0) > (fx.expiresAt(b) ?? 0);

/** How long `fx models` has to renew a sign-in. */
const RENEW_WAIT_MS = 60_000;

/**
 * `model_signin_renew`: the person's ChatGPT sign-in held here, as its fingerprint and when its access ends (epoch
 * ms); with `renew`, renewed first. fx renews a sign-in only within a minute of its end, so a copy marked ending now
 * goes in a home of its own, where `fx models` renews it and asks OpenAI nothing else; the renewed one then replaces
 * the person's, unless the person signed in anew meanwhile. Nothing when this machine holds none.
 */
export async function renewSignin(
  home: string,
  env: Env,
  provider: string,
  personId: string,
  renew: boolean,
  /** What fx gets beside its own environment, which leaves out where OpenAI is: a test's stand-in OpenAI. */
  fxEnv: Env = {},
): Promise<{ fingerprint?: string; expiresAtMs?: number; renewed?: true }> {
  if (provider !== "openai") throw invalid(`only a ChatGPT sign-in is renewed by the workspace, not ${provider}'s`);
  const dir = personDir(home, provider, personId);
  const text = readSignin(dir);
  const state = (t: string) => ({ fingerprint: signinFingerprint(t, provider), expiresAtMs: fx.expiresAt(t) });
  if (text === undefined || signinFingerprint(text, provider) === undefined) return {};
  if (!renew) return state(text);
  const scratch = join(home, DIR, provider, `.renew-${personId}`);
  rmSync(scratch, { recursive: true, force: true });
  mkdirPrivate(scratch);
  try {
    writeAtomic(join(scratch, fx.SIGNIN_FILE), JSON.stringify({ ...(JSON.parse(text) as object), expires_at_ms: Date.now() }));
    const spawnEnv = { ...fx.spawnEnv(env, { kind: "signin" }, scratch), FX_MODEL: RENEW_MODEL, ...fxEnv };
    const proc = Bun.spawn([await fx.ensure(), "models"], { env: spawnEnv, cwd: scratch, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: RENEW_WAIT_MS });
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const renewed = readSignin(scratch);
    if (renewed === undefined || signinFingerprint(renewed, provider) === undefined || signinFingerprint(renewed, provider) === signinFingerprint(text, provider)) {
      throw new Error(`fx didn't renew ${shown(personId, provider)}: ${lastWords(`${out}\n${err}`)}`);
    }
    if (fx.accountOf(renewed) !== fx.accountOf(text)) throw new Error(`fx renewed ${shown(personId, provider)} as another account`);
    // A sign-in made anew while this ran stays: it is the person's newest.
    if (readSignin(dir) !== text) return state(readSignin(dir) ?? renewed);
    writeAtomic(signinFile(dir), renewed);
    return { ...state(renewed), renewed: true };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The model `fx models` is told: it lists nothing without one. */
const RENEW_MODEL = CATALOG.find((m) => m.company === "openai")!.id;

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
