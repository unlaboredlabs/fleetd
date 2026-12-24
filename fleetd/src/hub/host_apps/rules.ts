// A workspace's own app on GitCafe or Origin, without the hub: what one host's file (gitcafe.ts, origin.ts) must say,
// what a token may be asked for, how many an hour, and the lines a person reads. index.ts does the calls.
import type { KeyObject } from "node:crypto";
import type { HostApp, HostAppGuideOutput, HostAppTest } from "../../shared/contracts.ts";
import { HOSTS, type HostFacts } from "../../shared/git_host.ts";
import type { TokenHost } from "../../shared/git_login.ts";
import type { HostToken } from "../host_tokens/rules.ts";
import { isoMs } from "../store/time.ts";

export type AppHost = TokenHost;
export const APP_HOSTS: readonly AppHost[] = ["gitcafe", "origin"];
export const hostName = (host: AppHost): string => (HOSTS[host] as HostFacts).name;

/** The design's sentence for a repo that is only a mirror or sync of a GitHub repo. */
export const ON_GITHUB = "This repo lives on GitHub. Add it from there.";

/** Where a host answers: its pages and its API. Other addresses in tests, which point both at a stand-in. */
export type Endpoints = { web: string; api: string };

/** What names the app in its JWTs. */
export type AppIds = { appId: string; keyId?: string };

/** What is kept of an app beside its ids and its sealed key (`host_apps.data`). Never a key or a token. */
export type AppFacts = {
  /** GitCafe: the Key ID its public key was registered under, each JWT's `kid`. */
  keyId?: string;
  /** GitCafe: the app's slug, which its install page is named by. */
  slug?: string;
  /** Origin: the callback the app was registered with, which its install page returns to. */
  redirect?: string;
  /** GitCafe: the installation's bot, whose reviews and checks are fleetd's own. */
  actorId?: string;
  state: HostApp["state"];
  createdAt: string;
  lastTest?: HostAppTest;
  /** What the installation was not given, of what fleetd asks for. */
  missing?: string[];
  /** While disconnecting: when it began, and whether the host's own read last showed the installation. */
  disconnectAt?: string;
  stillInstalled?: boolean;
  /** While disconnecting: the host last gave the answer that is alike for an app uninstalled and a key not taken (`Kit.shut`). */
  shut?: boolean;
};

export type AppRow = { host: AppHost; appId: string; installationId?: string; account?: string; facts: AppFacts };

/** An installation as the host reads it to the app's own key. */
export type Installation = {
  id: string;
  appId: string;
  /** The organization or namespace it is on. */
  account: string;
  actorId?: string;
  /** What it was given, in the host's own scope names. */
  scopes: string[];
  /** Uninstalled: the host still answers for it, and says so. */
  gone: boolean;
  /** Why no token can be had now though it is installed (paused, suspended). */
  held?: string;
};

/** A repo the installation reaches, as the host lists it. */
export type DirRepo = {
  id: string;
  repo: string;
  url: string;
  private: boolean;
  description?: string;
  pushedAt?: string;
  /** Only a mirror of a GitHub repo; undefined where the host's list doesn't say and each repo's own read does. */
  mirror?: boolean;
};

/**
 * A token's reach: these repos by the host's own ids, with these scopes. Without `repoIds` only for the hub's read of
 * the repo list, which is how a repo's id is learnt at all: every repo of the installation, and nothing but reading.
 * `repos` are the same repos by fleetd's names, for a host that answers a mint with names and not ids (GitCafe).
 */
export type Grant = { repoIds?: string[]; repos?: string[]; scopes: string[] };

export type GuideAsk = { name: string; organization?: string; redirect?: string; hubUrl?: string };

/**
 * One host, whole: its addresses, the names of its fields, what the admin pastes and how its app signs. Each host has
 * one file that says all of it.
 */
export type Kit = {
  host: AppHost;
  endpoints: Endpoints;
  /** What the app asks for at install, what the hub's own token holds, and what the read of the repo list holds. */
  scopes: { app: readonly string[]; hub: readonly string[]; directory: readonly string[] };
  /** The most repos one token may name. */
  maxRepos: number;
  /** How many tokens an hour one installation may have made; undefined: the host names no limit. */
  mintsAnHour?: number;
  ids: { app: RegExp; installation: RegExp; keyId?: RegExp; slug?: RegExp; organization: RegExp };
  /** The pasted private key, or a `KeyError` saying what kind the host takes. */
  key(pem: string): KeyObject;
  /** The app's JWT for one call to `url` at `nowS`; `mint`: the call asks for a token. */
  jwt(key: KeyObject, ids: AppIds, url: string, nowS: number, mint: boolean): string;
  guide(ep: Endpoints, ask: GuideAsk): Omit<HostAppGuideOutput, "host" | "next" | "truncated">;
  /** The host's page that installs the app; the caller adds its own `state`. */
  installUrl(ep: Endpoints, app: { appId: string; slug?: string; redirect?: string }): string | undefined;
  /** Where an admin uninstalls it by hand. */
  uninstallUrl(ep: Endpoints, account: string): string;
  /** A path only the app's own key reads, which proves a key before any installation exists, and the app id it answers. */
  appPath?: string;
  appId?(body: unknown): string;
  installationPath(id: string): string;
  installation(body: unknown): Installation;
  /**
   * Whether an answer is the one the host gives both for an installation that is gone and for a key it doesn't take,
   * where it tells the two apart by nothing (GitCafe); absent where they differ.
   */
  shut?(status: number, body: unknown): boolean;
  mintPath(id: string): string;
  /** The mint as the host takes it: the JWT in the body or as the bearer. */
  mintRequest(jwt: string, grant: Grant): { bearer?: string; body: unknown };
  /** The status of a token made. */
  mintStatus: number;
  /** The token the host answered with, checked against what was asked; throws when it reaches more. */
  minted(body: unknown, asked: { installationId: string; grant: Grant }): HostToken;
  /** How access ends at the host: it deletes the installation itself, or each token is revoked with itself. */
  end: { kind: "delete"; path(id: string): string } | { kind: "revoke"; path: string };
  listPath(account: string, after?: string): string;
  listed(body: unknown): { repos: DirRepo[]; next?: string };
  /** Where the host's list doesn't say which repos mirror GitHub: the read of one repo that does, and its answer. */
  mirrorPath?(repo: string): string;
  mirrored?(body: unknown): boolean;
  /** The repo (fleetd's name) an API path is about; undefined for one about no repo. */
  repoOf(path: string): string | undefined;
  /** A scope in the host's own spelling. */
  scope(s: string): string;
};

/** Scopes fleetd never asks any host for: Origin's lets a token act as any member of the namespace. */
export const NEVER = ["namespace:user_tokens:write"];

/**
 * The reach of a token to mint, or throws before any call: a host reads an empty list of repos or of scopes as
 * "everything the installation has", so neither is ever sent empty; nor is a scope fleetd never asks for.
 */
export function grant(kit: Kit, repoIds: readonly string[], scopes: readonly string[]): Grant & { repoIds: string[] } {
  const name = hostName(kit.host);
  if (repoIds.length === 0 || repoIds.some((r) => r.trim() === "")) {
    throw new Error(`a ${name} token must name its repos: one with none named would reach every repo of the account`);
  }
  if (scopes.length === 0 || scopes.some((s) => s.trim() === "")) {
    throw new Error(`a ${name} token must name its scopes: one with none named would hold every permission of the account`);
  }
  const asked = [...new Set(scopes.map((s) => kit.scope(s)))].sort();
  const never = asked.find((s) => NEVER.includes(s));
  if (never !== undefined) throw new Error(`fleetd never asks ${name} for ${never}`);
  const ids = [...new Set(repoIds)].sort();
  if (ids.length > kit.maxRepos) throw new Error(`a ${name} token names at most ${kit.maxRepos} repos, and ${ids.length} were asked for`);
  return { repoIds: ids, scopes: asked };
}

/** The mints of the last hour: an installation is held under its host's limit, with room left for the next hour's. */
export class Budget {
  readonly #at: number[] = [];
  constructor(readonly anHour: number | undefined) {}

  /** When the next token can be made, when none can now. */
  waitUntil(now: number): number | undefined {
    if (this.anHour === undefined) return undefined;
    while (this.#at.length > 0 && now - this.#at[0]! >= HOUR_MS) this.#at.shift();
    return this.#at.length < this.anHour ? undefined : this.#at[0]! + HOUR_MS;
  }

  spend(now: number): void {
    if (this.anHour !== undefined) this.#at.push(now);
  }
}
const HOUR_MS = 60 * 60_000;

export function testSaid(ok: boolean, text: string, nowMs: number): HostAppTest {
  return { at: isoMs(nowMs), ok, said: [...text.replace(/[\r\n]+/g, " ")].slice(0, 1000).join("") || "Nothing was said." };
}

/** What the app asks for and the installation was not given: a write the host gave covers its read. */
export function missingOf(asked: readonly string[], given: readonly string[]): string[] {
  const has = new Set(given);
  const level = (s: string) => s.slice(s.lastIndexOf(":") + 1);
  const family = (s: string) => s.slice(0, s.lastIndexOf(":"));
  const covers = (s: string) =>
    has.has(s) || (level(s) === "read" && (has.has(`${family(s)}:write`) || has.has(`${family(s)}:admin`))) || (level(s) === "write" && has.has(`${family(s)}:admin`));
  return asked.filter((s) => !covers(s));
}

/** What a passing read of the installation says. */
export function installedLine(host: AppHost, account: string, repos: number, missing: readonly string[]): string {
  const name = hostName(host);
  const what = repos === 1 ? "1 repo" : `${repos} repos`;
  const base = `fleetd's app is installed on ${account} at ${name} (${what}), and its tokens work.`;
  return missing.length === 0 ? base : `${base} It was not given ${missing.join(", ")}: approve them on ${name}.`;
}

const heldLine = (machines: readonly string[]): string =>
  machines.length === 0
    ? ""
    : ` ${machines.join(", ")} ${machines.length === 1 ? "is" : "are"} offline and still ${machines.length === 1 ? "holds" : "hold"} a token, which ends by itself within 15 minutes and is taken out when ${machines.length === 1 ? "it returns" : "they return"}.`;

/** What is left of a disconnect, in a line for the card. */
export function leftLine(host: AppHost, machines: readonly string[], stillInstalled: boolean): string {
  const name = hostName(host);
  if (stillInstalled) return `Uninstall fleetd on ${name} to finish.${heldLine(machines)}`;
  return `fleetd's app is gone from ${name}.${heldLine(machines)}`;
}

/** What is left once the host gives that one answer (`Kit.shut`): only an admin can see which it is. */
export function shutLeftLine(host: AppHost, machines: readonly string[]): string {
  const name = hostName(host);
  return `${name} takes no more calls from fleetd's app: it was uninstalled there, or its key was revoked. If ${name} still lists it, uninstall it there. Then check again to finish.${heldLine(machines)}`;
}
/** Why it can't finish yet: a key can be retired with the tokens it made still good. */
export const SHUT_WAIT = "A token made earlier may still work there, for 15 minutes at most: it can finish after that.";

/** A disconnect that ended on a host's answer that is the same for an app uninstalled and for a key it no longer takes. */
export function shutLine(host: AppHost, machines: readonly string[]): string {
  const name = hostName(host);
  return `This workspace has forgotten its ${name} app and its key, and ${name} takes no more calls from it: it was uninstalled there, or its key was revoked. If ${name} still lists it, uninstall it there.${heldLine(machines)}`;
}

/** A disconnect that ended without the host's own read: its key is no longer taken there, so nothing says it is gone. */
export function unreadLine(host: AppHost, machines: readonly string[]): string {
  const name = hostName(host);
  return `This workspace has forgotten its ${name} app and its key, which ${name} no longer takes. fleetd couldn't read whether the app is still installed there: uninstall it on ${name} if it is.${heldLine(machines)}`;
}
