// What the hosts area runs on: fleetd's own app on GitCafe and on Origin as the service's configuration gives each
// (never made up here), where each host answers, and how a team's tokens are sealed (the team's key). With a host's
// variables unset, nothing about that host shows and nothing changes: its routes answer 404, its card isn't listed,
// no token is made. An error names the variable, never its value.
import type { KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import type { HostApp } from "fleetd/contracts";
import { GITCAFE } from "fleetd/hub/host_apps/gitcafe";
import { ORIGIN } from "fleetd/hub/host_apps/origin";
import { type AppHost, type Endpoints, type Kit } from "fleetd/hub/host_apps/rules";
import { perInstance, type Service } from "../area.ts";
import type { Ports } from "../github/ports.ts";
import type { Sealing } from "../github/sealing.ts";
import { open, seal } from "../vault/team_keys.ts";
import { KeySets } from "./jose.ts";

export const KITS: Record<AppHost, Kit> = { gitcafe: GITCAFE, origin: ORIGIN };

/**
 * fleetd's app on one host. `clientId` and `webhookSecret`: GitCafe's sign-in client and webhook secret; Origin has
 * neither. `ownInstallation`: an installation of the app's own, never a team's, read to learn
 * whether GitCafe takes the key (./disconnect.ts `look`). `own`: this app is no app of fleetd's but the workspace's.
 */
export type AppConfig = { appId: string; key: KeyObject; keyId?: string; slug?: string; clientId?: string; webhookSecret?: string; ownInstallation?: string; own?: OwnApp };

/** An app the one workspace of a self-hosted service made itself: its admin gave its key, and disconnecting throws it away. fleetd's own apps have none of this. */
export type OwnApp = {
  /** What the tools show of it beside its id: when it was given, the page to install it on, its last test. */
  readonly shows: Pick<HostApp, "createdAt" | "keyId" | "slug" | "redirect" | "installUrl" | "lastTest">;
  /** `host_app_test` while it is installed nowhere: its key tried on the host. */
  test(): Promise<HostApp>;
  /** Its key is thrown away, and the workspace has no app on the host. */
  forget(): void;
};

export type Deps = {
  apps: Partial<Record<AppHost, AppConfig>>;
  endpoints: Record<AppHost, Endpoints>;
  sealing: Sealing;
  /** A test's stand-ins for machines (src/github/ports.ts). */
  ports?: Ports;
  sleep?: (ms: number) => Promise<void>;
};

export const GITCAFE_VARIABLES = ["GITCAFE_APP_ID", "GITCAFE_APP_SLUG", "GITCAFE_APP_KEY_ID", "GITCAFE_APP_KEY_FILE", "GITCAFE_APP_CLIENT_ID", "GITCAFE_APP_WEBHOOK_SECRET"] as const;
export const ORIGIN_VARIABLES = ["ORIGIN_APP_ID", "ORIGIN_APP_KEY_FILE"] as const;

type Env = Record<string, string | undefined>;

function checked(name: string, value: string | undefined, both: string): string {
  let url: URL;
  try {
    url = new URL(value ?? "");
  } catch {
    throw new Error(`${name} is not a URL: ${both}`);
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new Error(`${name} must be https`);
  return url.href.replace(/\/$/, "");
}

/**
 * Where each host answers: its own address (fleetd's kit), unless the service's variables say otherwise (a stand-in):
 * FLEETD_GITCAFE_URL for GitCafe, FLEETD_ORIGIN_API_URL and FLEETD_ORIGIN_WEB_URL, both or neither, for Origin.
 * Anything but https is refused unless it is on this host.
 */
export function endpointsFrom(env: Env): Record<AppHost, Endpoints> {
  const cafe = env.FLEETD_GITCAFE_URL;
  const api = env.FLEETD_ORIGIN_API_URL;
  const web = env.FLEETD_ORIGIN_WEB_URL;
  const both = "set FLEETD_ORIGIN_API_URL and FLEETD_ORIGIN_WEB_URL both, or neither";
  const at = cafe === undefined ? undefined : checked("FLEETD_GITCAFE_URL", cafe, "leave it unset for git.cafe");
  return {
    gitcafe: at === undefined ? GITCAFE.endpoints : { web: at, api: at },
    origin: api === undefined && web === undefined ? ORIGIN.endpoints : { api: checked("FLEETD_ORIGIN_API_URL", api, both), web: checked("FLEETD_ORIGIN_WEB_URL", web, both) },
  };
}

function appOf(env: Env, kit: Kit, name: string, variables: readonly string[], idOf: string, keyFile: string): { value(v: string): string; key: KeyObject } | undefined {
  if (variables.every((v) => !env[v])) return undefined;
  let pem: string | undefined;
  try {
    pem = env[keyFile] ? readFileSync(env[keyFile], "utf8") : undefined;
  } catch {
    throw new Error(`${keyFile}: the file can't be read`);
  }
  // Part of an app is no reason to keep the whole service down: the host stays off, and the log says what it lacks.
  const missing = variables.flatMap((v) => (!env[v] ? [`${v} is not set`] : v === keyFile && !pem?.trim() ? [`${v}: the file is empty`] : []));
  if (missing.length > 0) {
    console.error(`git hosts: ${name} is off: ${missing.join(", ")}. fleetd's ${name} app takes all of ${variables.join(", ")}, or none.`);
    return undefined;
  }
  const value = (v: string) => env[v] as string;
  if (!kit.ids.app.test(value(idOf))) throw new Error(`${idOf} isn't a ${name} app's id`);
  try {
    return { value, key: kit.key(pem as string) };
  } catch {
    throw new Error(`${keyFile}: the file doesn't hold the app's private key (PEM, of the kind ${name} takes)`);
  }
}

/**
 * fleetd's apps as the environment gives them: a host with none of its variables set isn't there, and everything else
 * works. With some but not all of a host's (an id without its key) that host isn't there either, and the log names what
 * is missing. A value that isn't one, or a key file that doesn't hold a key of that host's kind, and the instance
 * doesn't start. GITCAFE_APP_INSTALLATION_ID may be unset beside the others: a GitCafe disconnect then finishes only on
 * GitCafe's signed event.
 */
export function appsFrom(env: Env): Partial<Record<AppHost, AppConfig>> {
  const out: Partial<Record<AppHost, AppConfig>> = {};
  const cafe = appOf(env, GITCAFE, "GitCafe", GITCAFE_VARIABLES, "GITCAFE_APP_ID", "GITCAFE_APP_KEY_FILE");
  if (cafe) {
    if (!GITCAFE.ids.slug?.test(cafe.value("GITCAFE_APP_SLUG"))) throw new Error("GITCAFE_APP_SLUG isn't a GitCafe app's slug (as in git.cafe/apps/<slug>)");
    if (!GITCAFE.ids.keyId?.test(cafe.value("GITCAFE_APP_KEY_ID"))) throw new Error("GITCAFE_APP_KEY_ID isn't a GitCafe key's id");
    if (!/^[A-Za-z0-9._-]{1,200}$/.test(cafe.value("GITCAFE_APP_CLIENT_ID"))) throw new Error("GITCAFE_APP_CLIENT_ID isn't a GitCafe sign-in client's id");
    if (cafe.value("GITCAFE_APP_WEBHOOK_SECRET").length < 16) throw new Error("GITCAFE_APP_WEBHOOK_SECRET is shorter than 16 characters");
    const own = env.GITCAFE_APP_INSTALLATION_ID;
    if (own && !GITCAFE.ids.installation.test(own)) throw new Error("GITCAFE_APP_INSTALLATION_ID isn't a GitCafe installation's id");
    out.gitcafe = {
      appId: cafe.value("GITCAFE_APP_ID"),
      key: cafe.key,
      keyId: cafe.value("GITCAFE_APP_KEY_ID"),
      slug: cafe.value("GITCAFE_APP_SLUG"),
      clientId: cafe.value("GITCAFE_APP_CLIENT_ID"),
      webhookSecret: cafe.value("GITCAFE_APP_WEBHOOK_SECRET"),
      ...(own ? { ownInstallation: own } : {}),
    };
  }
  const origin = appOf(env, ORIGIN, "Origin", ORIGIN_VARIABLES, "ORIGIN_APP_ID", "ORIGIN_APP_KEY_FILE");
  if (origin) out.origin = { appId: origin.value("ORIGIN_APP_ID"), key: origin.key };
  return out;
}

/** What the service's own area runs on. */
export const DEPS: Deps = { apps: appsFrom(process.env), endpoints: endpointsFrom(process.env), sealing: { seal, open } };

/** This instance's own: what its area was made with (a test's stand-in hosts), and its copy of the hosts' keys. */
export const hosts = perInstance<{ deps: Deps; keys: KeySets }>((service: Service) => ({ deps: DEPS, keys: new KeySets(() => service.clock.now()) }));
