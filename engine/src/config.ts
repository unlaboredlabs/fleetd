// Everything an instance is told comes from its environment; the README lists the variables. Nothing here prints a
// value: an error names the variable only.
import { readFileSync } from "node:fs";
import { databaseUrl } from "./database_url.ts";
import { MasterKey } from "./vault/master_key.ts";

export { databaseUrl };

export type Address = { hostname: string; port: number };

export type Config = {
  /** The pooler (port 6432), as the service's role. */
  databaseUrl: string;
  /** Postgres itself (port 5432), same role: the one LISTEN connection. */
  directUrl: string;
  poolMax: number;
  prepare: boolean;
  peerKey: string;
  /** Wraps every team's own keys; only src/vault/ uses it. */
  masterKey: MasterKey;
  /** The master key before this one, while a rotation re-wraps the teams' keys. */
  masterKeyOld?: MasterKey;
  /**
   * Which of a team's keys seals its bots' saved browser sign-ins at rest (src/browser/signins.ts). Unset: its `seal`
   * key. `vault`: its vault key, for a service whose master key can be shut (a self-hosted workspace that keeps it
   * behind a passphrase): the sign-ins are then locked with the vault's items. Never from the environment.
   */
  signinsKey?: "vault";
  http: Address;
  peer: Address;
  name: string;
  baseDomain: string;
  /**
   * WEB_APP_ORIGIN: where the web app answers. Unset, `https://app.<base domain>`; only a local build
   * sets it, to a loopback `http://127.0.0.1:<port>`, the address a local sign-in comes back to.
   */
  webOrigin?: string;
  /**
   * COMPOSIO_API_KEY: the Composio key, which the Google connection runs on (src/google/). It acts for every
   * workspace's accounts there, so it stays in this process: never printed, logged, or sent to a machine or an agent.
   * Unset, or not one, no Google account connects. `authConfig`, COMPOSIO_GOOGLE_AUTH_CONFIG: the auth config people
   * sign in through, which says whose Google app Google's screen names; unset, Composio's shared one. `apiUrl` is
   * Composio's own; only a test points it at a stand-in.
   */
  composio?: { key: string; authConfig?: string; apiUrl?: string; webhookSecret?: string };
  /**
   * PREVIEW_DOMAIN, else the fleet's (`Fleet`): the domain share links open on, `<name>.<preview domain>`
   * (src/share_links/), its own and never the base domain or under it, so a preview shares no cookie and no reputation
   * with the service's own hosts. Unset, a share link can't be made and the tools say so.
   */
  previewDomain?: string;
};

export type Env = Record<string, string | undefined>;

export function need(env: Env, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/**
 * PREVIEW_DOMAIN, else the fleet's, checked: a plain
 * domain of two labels or more, apart from the base domain. A test or a local build sets its own stand-in.
 */
function previewDomain(env: Env, fleet: string | undefined, base: string): string | undefined {
  const value = (env.PREVIEW_DOMAIN ?? fleet)?.trim().toLowerCase().replace(/\.$/, "");
  if (!value) return undefined;
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value)) throw new Error("PREVIEW_DOMAIN must be a domain, such as previews.example");
  if (value === base || value.endsWith(`.${base}`) || base.endsWith(`.${value}`)) throw new Error("PREVIEW_DOMAIN must be a domain of its own, apart from BASE_DOMAIN");
  return value;
}

/** The master key in the file `name` names, to bind with `sealedAs`. The service never makes one: without the file it doesn't start. */
function masterKey(env: Env, name: string, sealedAs: string | undefined): MasterKey {
  const path = need(env, name);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new Error(`${name}: the file can't be read`);
  }
  const key = MasterKey.parse(text, sealedAs);
  if (!key) throw new Error(`${name}: the file must hold 32 random bytes in base64 (openssl rand -base64 32)`);
  return key;
}

function address(env: Env, name: string): Address {
  const match = need(env, name).match(/^(.+):(\d+)$/);
  if (!match) throw new Error(`${name} must be <address>:<port>`);
  return { hostname: match[1] as string, port: Number(match[2]) };
}

export function choice<T>(env: Env, name: string, values: Record<string, T>, otherwise: T): T {
  const value = env[name];
  if (!value) return otherwise;
  if (!(value in values)) throw new Error(`${name} must be one of: ${Object.keys(values).join(", ")}`);
  return values[value] as T;
}

/** WEB_APP_ORIGIN: a loopback http origin with its port, for a local build; nothing else. */
function webOrigin(env: Env): string | undefined {
  const value = env.WEB_APP_ORIGIN;
  if (!value) return undefined;
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}$/.test(value)) throw new Error("WEB_APP_ORIGIN must be http://127.0.0.1:<port> (a local build only)");
  return value;
}

/**
 * DATABASE_POOL_MAX's default: the connections an instance's background work (jobs, follows, pumps, lead calls) shares:
 * room for a burst of it, while the pooler bounds what Postgres sees.
 */
export const POOL_MAX = 6;

/**
 * What whoever starts the instance knows beside its environment, which goes first: the domain its share links open on, and its base domain.
 * `sealedAs`: what its keys and kept secrets are bound with (src/vault/master_key.ts), for a service that began with a text of its own; never from the environment.
 */
export type Fleet = { previewDomain?: string; baseDomain?: string; sealedAs?: string };

export function configFromEnv(env: Env = process.env, fleet: Fleet = {}): Config {
  const peerKey = need(env, "PEER_KEY");
  if (peerKey.length < 32) throw new Error("PEER_KEY must be at least 32 characters");
  const poolMax = Number(env.DATABASE_POOL_MAX || POOL_MAX);
  if (!Number.isInteger(poolMax) || poolMax < 1) throw new Error("DATABASE_POOL_MAX must be a whole number, 1 or more");
  const web = webOrigin(env);
  // A Composio key that isn't one never stops the service: Google connections are off then.
  let composioKey = env.COMPOSIO_API_KEY?.trim();
  if (composioKey && !/^[A-Za-z0-9_-]{16,200}$/.test(composioKey)) {
    console.error("config: COMPOSIO_API_KEY isn't a Composio key (one word of letters, digits, - and _): Google connections are off");
    composioKey = undefined;
  }
  // A wrong auth config would send people to the wrong Google app: off too, never the shared app in its place.
  const authConfig = env.COMPOSIO_GOOGLE_AUTH_CONFIG?.trim();
  if (composioKey && authConfig && !/^[A-Za-z0-9_-]{4,100}$/.test(authConfig)) {
    console.error("config: COMPOSIO_GOOGLE_AUTH_CONFIG isn't an auth config's id (ac_…): Google connections are off");
    composioKey = undefined;
  }
  // What signs Composio's deliveries of new mail. Without one it takes none, and no bot can be set to hear about new mail.
  let composioWebhook = composioKey ? env.COMPOSIO_WEBHOOK_SECRET?.trim() || undefined : undefined;
  if (composioWebhook && !/^[\x21-\x7e]{16,500}$/.test(composioWebhook)) {
    console.error("config: COMPOSIO_WEBHOOK_SECRET isn't a webhook subscription's secret: new mail for bots is off");
    composioWebhook = undefined;
  }
  const name = need(env, "INSTANCE_NAME");
  const baseDomain = (env.BASE_DOMAIN || fleet.baseDomain || need(env, "BASE_DOMAIN")).toLowerCase();
  const preview = previewDomain(env, fleet.previewDomain, baseDomain);
  return {
    databaseUrl: databaseUrl(env, "DATABASE_URL"),
    directUrl: databaseUrl(env, "DATABASE_DIRECT_URL"),
    poolMax,
    prepare: choice(env, "DATABASE_PREPARE", { on: true, off: false }, true),
    peerKey,
    masterKey: masterKey(env, "MASTER_KEY_FILE", fleet.sealedAs),
    ...(env.MASTER_KEY_OLD_FILE ? { masterKeyOld: masterKey(env, "MASTER_KEY_OLD_FILE", fleet.sealedAs) } : {}),
    http: address(env, "HTTP_ADDR"),
    peer: address(env, "PEER_ADDR"),
    name,
    baseDomain,
    ...(web ? { webOrigin: web } : {}),
    ...(composioKey ? { composio: { key: composioKey, ...(authConfig ? { authConfig } : {}), ...(composioWebhook ? { webhookSecret: composioWebhook } : {}) } } : {}),
    ...(preview ? { previewDomain: preview } : {}),
  };
}
