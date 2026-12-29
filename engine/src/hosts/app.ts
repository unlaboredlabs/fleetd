// What fleetd asks GitCafe and Origin as its own app, with the service's key: what an installation is, a token for
// one, and their end. How each host is asked and what its answers mean is fleetd's (fleetd/hub/host_apps: the kits and
// `grant`); here is only the sending, with the words the self-hosted workspace says for the same refusals.
import { type AppHost, type Grant, hostName, type Installation } from "fleetd/hub/host_apps/rules";
import { KeyError } from "fleetd/hub/host_apps/sign";
import { type HostToken, scrubbed } from "fleetd/hub/host_tokens/rules";
import { hostOfToken } from "fleetd/shared/git_login";
import type { Service } from "../area.ts";
import { type AppConfig, type Deps, KITS } from "./deps.ts";
import * as cafe from "./gitcafe_facts.ts";

const TIMEOUT_MS = 30_000;

/** A host that can't be reached, or that refused what fleetd's app asked: never holds a token or a key. */
export class HostError extends Error {
  constructor(
    message: string,
    /** The host didn't answer at all: asked again later, nothing is concluded from it. */
    readonly unreachable = false,
  ) {
    super(message);
  }
}

/** The host has no installation of fleetd's app by the id asked with, or answered as it does for one: what makes fleetd read the installation again (./disconnect.ts). */
export class Uninstalled extends HostError {}

export type Answer = { status: number; body: unknown };

/** What a host said with a status, cut short and with no token in it. */
export function said(status: number, body: unknown): string {
  const b = (body ?? {}) as Record<string, unknown>;
  const text = [b.detail, b.title, b.message, b.error].find((v): v is string => typeof v === "string" && v.trim() !== "") ?? "";
  const clean = scrubbed(text.replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "…")).replace(/[\r\n]+/g, " ");
  return clean === "" ? `HTTP ${status}` : `HTTP ${status}: ${[...clean].slice(0, 200).join("")}`;
}

/** One request to the host's API: never follows a redirect, so a token goes nowhere but the host. */
export async function send(deps: Deps, host: AppHost, method: string, path: string, opts: { bearer?: string; body?: unknown; form?: URLSearchParams } = {}): Promise<Answer> {
  const headers: Record<string, string> = { accept: "application/json", "user-agent": "fleetd" };
  if (opts.bearer !== undefined) headers.authorization = `Bearer ${opts.bearer}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  if (opts.form !== undefined) headers["content-type"] = "application/x-www-form-urlencoded";
  const sent = opts.body !== undefined ? { body: JSON.stringify(opts.body) } : opts.form !== undefined ? { body: opts.form.toString() } : {};
  let answer: Response;
  try {
    answer = await fetch(`${deps.endpoints[host].api}${path}`, { method, headers, ...sent, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    throw new HostError(`${hostName(host)} can't be reached: ${scrubbed((error as Error).message ?? String(error))}`, true);
  }
  const text = await answer.text().catch(() => "");
  if ((answer.headers.get("content-type") ?? "").includes("json")) {
    try {
      return { status: answer.status, body: JSON.parse(text) as unknown };
    } catch {
      return { status: answer.status, body: null };
    }
  }
  return { status: answer.status, body: text === "" ? null : text };
}

const idsOf = (app: AppConfig) => ({ appId: app.appId, ...(app.keyId === undefined ? {} : { keyId: app.keyId }) });

function assertion(deps: Deps, service: Service, host: AppHost, app: AppConfig, path: string, mint: boolean): string {
  try {
    return KITS[host].jwt(app.key, idsOf(app), `${deps.endpoints[host].api}${path}`, Math.floor(service.clock.now() / 1000), mint);
  } catch (error) {
    throw new HostError(error instanceof KeyError ? error.message : `the ${hostName(host)} app's key couldn't sign`);
  }
}

/** That the host refused the app's key. One the workspace made itself was given by its admin, who is told what to check. */
export function refusedKey(host: AppHost, status: number, body: unknown, own = false): string {
  const name = hostName(host);
  if (!own) return `${name} refused fleetd's app key (${said(status, body)})`;
  const installed = KITS[host].shut?.(status, body) ? "that the app is installed there with every permission fleetd asks for, " : "";
  const pair = "that the public key registered there is the pair of the private key pasted here";
  return `${name} refused the app's key (${said(status, body)}): check ${installed}the app ID, ${KITS[host].ids.keyId ? "the Key ID, " : ""}and ${pair}.`;
}

export type InstallRead = { kind: "ok"; installation: Installation } | { kind: "gone" } | { kind: "refused"; status: number; why: string; shut?: true };

/**
 * The installation as the host itself says it, asked with fleetd's own key: the only thing a binding, a cut or a
 * "gone" is ever decided on. `gone`: the host has none by that id, or says it was uninstalled. `shut`: GitCafe's
 * answer, the same for an installation uninstalled and for a key it doesn't take. One key serves every team, so by
 * itself it says nothing of this one: ./disconnect.ts `look` finds out which it is.
 */
export async function readInstallation(deps: Deps, service: Service, host: AppHost, id: string): Promise<InstallRead> {
  const app = deps.apps[host];
  if (!app) throw new HostError(`fleetd's ${hostName(host)} app isn't set up on this service`);
  const kit = KITS[host];
  const path = kit.installationPath(id);
  const got = await send(deps, host, "GET", path, { bearer: assertion(deps, service, host, app, path, false) });
  if (got.status === 404) return { kind: "gone" };
  if (host === "gitcafe" && cafe.shut(got.status, got.body)) {
    return { kind: "refused", status: got.status, shut: true, why: app.own ? refusedKey(host, got.status, got.body, true) : `${hostName(host)} takes no calls from fleetd's app for this installation: it was uninstalled there, or the app's key was revoked` };
  }
  if (got.status === 401 || got.status === 403) return { kind: "refused", status: got.status, why: refusedKey(host, got.status, got.body, app.own !== undefined) };
  if (got.status !== 200) throw new HostError(`${hostName(host)} didn't answer for the installation (${said(got.status, got.body)})`, got.status >= 500 || got.status === 429);
  let installation: Installation;
  try {
    installation = kit.installation(got.body);
  } catch (error) {
    throw new HostError((error as Error).message);
  }
  return installation.gone ? { kind: "gone" } : { kind: "ok", installation };
}

/**
 * A new token of the installation for exactly `reach`, which fleetd's `grant` made (never an empty list, never a scope
 * fleetd doesn't ask for). What comes back is checked to be of that installation, that reach and that host's kind.
 */
export async function mint(deps: Deps, service: Service, host: AppHost, installation: { id: string; account: string }, reach: Grant): Promise<HostToken> {
  const app = deps.apps[host];
  const name = hostName(host);
  if (!app) throw new HostError(`fleetd's ${name} app isn't set up on this service`);
  const kit = KITS[host];
  const path = kit.mintPath(installation.id);
  const request = kit.mintRequest(assertion(deps, service, host, app, path, true), reach);
  const got = await send(deps, host, "POST", path, request);
  if (got.status !== kit.mintStatus) {
    // Neither host tells an app uninstalled from a key it doesn't take in this answer (Origin 401, GitCafe 403):
    // reading the installation does at Origin, and at GitCafe tells both from a mint refused for anything else.
    const read = got.status === 401 || (host === "gitcafe" && cafe.shut(got.status, got.body)) ? await readInstallation(deps, service, host, installation.id) : undefined;
    if (got.status === 404 || read?.kind === "gone") throw new Uninstalled(`fleetd's app is no longer installed on ${installation.account} at ${name}`);
    if (read?.kind === "refused" && read.shut) throw new Uninstalled(read.why);
    if (read?.kind === "ok") throw new HostError(read.installation.held ?? `${name} made no token (${said(got.status, got.body)})`);
    if (got.status === 401 || got.status === 403) throw new HostError(refusedKey(host, got.status, got.body, app.own !== undefined));
    if (got.status === 429) throw new HostError(`${name} makes no more tokens for this installation for now: it tries again soon`, true);
    throw new HostError(`${name} made no token (${got.status === 200 || got.status === 201 ? `HTTP ${got.status}` : said(got.status, got.body)})`, got.status >= 500);
  }
  let token: HostToken;
  try {
    token = kit.minted(got.body, { installationId: installation.id, grant: reach });
  } catch (error) {
    throw new HostError(scrubbed((error as Error).message));
  }
  if (hostOfToken(token.token) !== host) throw new HostError(`${name} gave something that isn't one of its installation tokens`);
  return token;
}

/**
 * Ends one token at a host that takes tokens back one by one (GitCafe: asked as the token itself). True when it is
 * over there: taken back now, or already refused. A host that ends them with the installation (Origin) answers false.
 */
export async function revoke(deps: Deps, host: AppHost, token: string): Promise<boolean> {
  const end = KITS[host].end;
  if (end.kind !== "revoke") return false;
  try {
    const got = await send(deps, host, "DELETE", end.path, { bearer: token });
    return got.status === 204 || got.status === 200 || got.status === 401;
  } catch {
    return false;
  }
}

/**
 * Has the host end the installation itself, where fleetd's app may (Origin): every token of it ends with it. True
 * when the host took it or has none by that id. Where only the account's admin can (GitCafe), false.
 */
export async function endInstallation(deps: Deps, service: Service, host: AppHost, id: string): Promise<boolean> {
  const app = deps.apps[host];
  const end = KITS[host].end;
  if (!app || end.kind !== "delete") return false;
  const path = end.path(id);
  try {
    const got = await send(deps, host, "DELETE", path, { bearer: assertion(deps, service, host, app, path, false) });
    return got.status === 204 || got.status === 200 || got.status === 404;
  } catch {
    return false;
  }
}
