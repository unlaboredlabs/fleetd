// Each person's own sign-in to a model provider beside Claude (Google, for Antigravity), as the workspace routes their
// work to it (src/hub/model_accounts): one folder each, `<node home>/model-accounts/<provider>/<person id>/`, 0700,
// which the provider's agent runs with as its home (`agy acp --gemini-dir <folder>`). `model_signin` signs the person
// in there from the app; `model_signin_reseal` seals the sign-in to another machine and `model_signin_secret` keeps one
// sealed here (or forgets it), so it spreads as a Claude subscription does. Errors name the person, never show a value.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { mkdirPrivate } from "../config.ts";
import type { NodeBoxKey } from "../identity.ts";
import * as agy from "../runner/antigravity.ts";
import { Logins } from "../runner/login.ts";
import { fingerprintOf, writeAtomic } from "../secrets/files.ts";
import type { Env } from "../util.ts";
import { opened, resealTo } from "./accounts.ts";
import { invalid } from "./refusal.ts";

const DIR = "model-accounts";
/** Where agy keeps its sign-in in its home. */
const AGY_SIGNIN = join("antigravity-cli", "antigravity-oauth-token");
const PERSON = /^p_[a-z2-7]{8}$/;

/** A person's folder for `provider`; refuses a provider this node doesn't run or an id that is no person's. */
export function personDir(home: string, provider: string, personId: string): string {
  if (provider !== "google") throw invalid(`this node signs no ${provider} in`);
  if (!PERSON.test(personId)) throw invalid(`${personId} is no person's id`);
  return join(home, DIR, provider, personId);
}

const signinFile = (dir: string) => join(dir, AGY_SIGNIN);
const shown = (personId: string) => `${personId}'s Google sign-in`;

/** The sign-in agy keeps in `dir`, if any: one line of JSON. */
function readSignin(dir: string): string | undefined {
  const file = signinFile(dir);
  if (!existsSync(file)) return undefined;
  const text = readFileSync(file, "utf8").trim();
  return text || undefined;
}

/** What tells one sign-in from another: its refresh token, which agy keeps across the access tokens it refreshes. */
export function signinFingerprint(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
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
 * `model_signin`: without `code`, the person's sign-in when this machine holds a working one, else agy's sign-in
 * started in their folder and its URL; with `code`, that sign-in finished. Answers the plan and the fingerprint once
 * signed in.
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
  const now = await signedIn();
  if (now) return now;
  return { loginUrl: await login.start(agy.loginArgv(binary, dir), agy.loginEnv(env)) };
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
  const text = opened(sealed, shown(personId), boxKey);
  const fingerprint = signinFingerprint(text);
  if (fingerprint === undefined) throw invalid(`${shown(personId)} is not one agy keeps`);
  mkdirPrivate(join(signinFile(dir), ".."));
  writeAtomic(signinFile(dir), text);
  return fingerprint;
}

/** `model_signin_reseal`: the person's sign-in sealed to another machine's box key; none when this machine holds none. */
export const resealSignin = (home: string, provider: string, personId: string, to: string): string | undefined =>
  resealTo(readSignin(personDir(home, provider, personId)), to, shown(personId));

/** The folder a session on the person's sign-in runs with; throws when this machine holds none, so it never runs on
 * the machine's own sign-in instead. */
export function signinDirFor(home: string, provider: string, personId: string): string {
  const dir = personDir(home, provider, personId);
  if (readSignin(dir) === undefined) throw new Error(`this machine holds no ${shown(personId)}: sign in again in Settings while it is online`);
  return dir;
}
