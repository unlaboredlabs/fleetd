// What the service's own GitHub area runs on: where GitHub is, fleetd's one GitHub App, and how people's tokens are
// sealed (the team's key). A file of its own whose imports lead nowhere back (the client, the hub's App rules and the
// vault's key functions), so an area that reads these as it loads (the projects area's seams) never finds them unmade,
// whichever file loads first.
import { HOSTS } from "fleetd/shared/git_host";
import { readFileSync } from "node:fs";
import { signer } from "fleetd/hub/github_app/app_rules";
import { type Endpoints, GITHUB } from "./client.ts";
import type { AppConfig, Deps } from "./app.ts";
import { open, seal } from "../vault/team_keys.ts";

/**
 * Where GitHub answers: github.com, unless FLEETD_GITHUB_API_URL and FLEETD_GITHUB_WEB_URL both say otherwise (a test's
 * stand-in). Anything but https is refused unless it is on this host. Names of the service's own: GitHub's runners set
 * GITHUB_API_URL on every job.
 */
export function endpointsFrom(env: Record<string, string | undefined>): Endpoints {
  const api = env.FLEETD_GITHUB_API_URL;
  const web = env.FLEETD_GITHUB_WEB_URL;
  if (api === undefined && web === undefined) return GITHUB;
  const checked = (name: string, value: string | undefined): string => {
    let url: URL;
    try {
      url = new URL(value ?? "");
    } catch {
      throw new Error(`${name} is not a URL: set FLEETD_GITHUB_API_URL and FLEETD_GITHUB_WEB_URL both, or neither`);
    }
    const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new Error(`${name} must be https`);
    return url.href.replace(/\/$/, "");
  };
  return { api: checked("FLEETD_GITHUB_API_URL", api), web: checked("FLEETD_GITHUB_WEB_URL", web) };
}

/** The variables that give the service fleetd's GitHub App: all of them, or none. */
export const APP_VARIABLES = ["GITHUB_APP_ID", "GITHUB_APP_SLUG", "GITHUB_APP_CLIENT_ID", "GITHUB_APP_CLIENT_SECRET", "GITHUB_APP_KEY_FILE", "GITHUB_APP_WEBHOOK_SECRET"] as const;

/**
 * fleetd's GitHub App as the environment gives it, never made up here: undefined with none of APP_VARIABLES set
 * (GitHub isn't set up on this service, and everything else works). Some but not all of them, a value that isn't one,
 * or a key file that doesn't hold a key GitHub signs with, and the instance doesn't start. An error names the
 * variable, never its value.
 */
export function appFrom(env: Record<string, string | undefined>): AppConfig | undefined {
  const set = APP_VARIABLES.filter((name) => env[name]);
  if (set.length === 0) return undefined;
  const missing = APP_VARIABLES.filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not set: fleetd's GitHub App takes all of ${APP_VARIABLES.join(", ")}, or none`);
  const value = (name: (typeof APP_VARIABLES)[number]) => env[name] as string;
  const appId = Number(value("GITHUB_APP_ID"));
  if (!Number.isSafeInteger(appId) || appId <= 0) throw new Error("GITHUB_APP_ID isn't a GitHub App's id (a number)");
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(value("GITHUB_APP_SLUG"))) throw new Error(`GITHUB_APP_SLUG isn't a GitHub App's slug (as in ${HOSTS.github.key}/apps/<slug>)`);
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(value("GITHUB_APP_CLIENT_ID"))) throw new Error("GITHUB_APP_CLIENT_ID isn't a GitHub App's client id");
  if (value("GITHUB_APP_WEBHOOK_SECRET").length < 16) throw new Error("GITHUB_APP_WEBHOOK_SECRET is shorter than 16 characters");
  let pem: string;
  try {
    pem = readFileSync(value("GITHUB_APP_KEY_FILE"), "utf8");
  } catch {
    throw new Error("GITHUB_APP_KEY_FILE: the file can't be read");
  }
  try {
    signer(pem);
  } catch {
    throw new Error("GITHUB_APP_KEY_FILE: the file doesn't hold the App's private key (PEM, as GitHub hands it)");
  }
  return {
    appId,
    slug: value("GITHUB_APP_SLUG"),
    clientId: value("GITHUB_APP_CLIENT_ID"),
    clientSecret: value("GITHUB_APP_CLIENT_SECRET"),
    pem,
    webhookSecret: value("GITHUB_APP_WEBHOOK_SECRET"),
  };
}

const app = appFrom(process.env);

/** What the service's own area runs on; another area calling into this one uses it too (./index.ts). */
export const DEPS: Deps = { endpoints: endpointsFrom(process.env), sealing: { seal, open }, ...(app ? { app } : {}) };
