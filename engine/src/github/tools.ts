// `github_app_get` for everyone; `github_app_test` and `github_app_remove` for an owner's or admin's device
// (Settings › Workspace › Connections); `github_connect` and `github_disconnect` for a person's own devices (Settings ›
// Accounts › GitHub). No key, secret or token crosses any of them. The hub's hub/github_app/tools.ts, on fleetd's one
// App: `github_app_manifest` and `github_app_create`, which make a hub's own App, are left out; a team installs
// fleetd's (./install.ts), Test reads where it is installed, and Remove takes its installations off the team.
import type { GithubAppGetOutput, PersonGithub } from "fleetd/contracts";
import { ToolError } from "fleetd/shared/errors";
import { allowsEverywhere, type Call, type Caller, isHuman, requireRole, together, type Tx } from "../area.ts";
import { type Deps, GITHUB_APP_PERMISSIONS, getApp, installSettingsUrl, NOT_SET_UP, testApp, unbind } from "./app.ts";
import { account, accounts, connect, disconnect } from "./people.ts";
import { withdrawAll, withdrawPerson } from "./sessions.ts";
import { revokeCut } from "./cutoff.ts";
import { listPeople } from "../people/store.ts";
import { SUPPORT_EMAIL } from "../support.ts";
import { settingsPath } from "../settings_path.ts";

const CODE = /^[A-Za-z0-9_-]{1,200}$/;

function field(input: unknown, name: string, pattern: RegExp): string {
  const value = (input as Record<string, unknown> | null)?.[name];
  if (typeof value !== "string" || !pattern.test(value)) throw new ToolError("invalid", `${name}: ${value === undefined ? "missing" : `must match ${pattern.source}`}`);
  return value;
}

/** `name` when given, matching `pattern`; undefined when absent. */
function optional(input: unknown, name: string, pattern: RegExp): string | undefined {
  return (input as Record<string, unknown> | null)?.[name] === undefined ? undefined : field(input, name, pattern);
}

/** A GitHub failure as the tool's `failed`, in GitHub's own words. */
async function failing<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError("failed", (error as Error).message);
  }
}

/**
 * A person's device whose person is an owner or admin, with admin on every machine. A device's grants are capped by
 * its person's role when the key is read (src/auth.ts), so admin everywhere is only an owner's or admin's.
 */
export const administrator = (caller: Caller): boolean => isHuman(caller) && caller.person !== undefined && allowsEverywhere(caller, "admin");

function requireAdministrator(caller: Caller): void {
  if (!administrator(caller)) {
    throw new ToolError(
      "forbidden",
      "Only the workspace's owners and admins set up the workspace's GitHub App.",
      `Ask an owner or admin; they install fleetd's GitHub App from ${settingsPath("Connections")}.`,
    );
  }
}

/** The person behind a human key: only a person connects their own GitHub. A removed person's key reads as no key. */
function me(caller: Caller): { personId: string; name: string } {
  if (!isHuman(caller) || !caller.person) {
    throw new ToolError("forbidden", "Only a person connects their own GitHub, from one of their own devices.", "Open Settings › Account › GitHub in the desktop app.");
  }
  return caller.person;
}

const noneYet = (deps: Deps) =>
  deps.app
    ? new ToolError("not_found", "fleetd's GitHub App isn't installed for this workspace yet.", `An owner or admin installs it from ${settingsPath("Connections")}.`)
    : new ToolError("not_found", `${NOT_SET_UP}.`, `Write to ${SUPPORT_EMAIL}.`);

export async function githubAppGet(deps: Deps, tx: Tx, caller: Caller): Promise<GithubAppGetOutput> {
  requireRole(caller, "read");
  const isAdmin = administrator(caller);
  const myId = isHuman(caller) ? caller.person?.personId : undefined;
  const [connected, livePeople, ownAccount, app] = await together(
    isAdmin ? accounts(tx) : Promise.resolve(undefined),
    isAdmin ? listPeople(tx, false) : Promise.resolve([]),
    !isAdmin && myId !== undefined ? account(tx, myId) : Promise.resolve(undefined),
    getApp(tx, deps),
  );
  const mine = myId === undefined ? undefined : isAdmin ? connected?.get(myId) : ownAccount;
  const people: PersonGithub[] = isAdmin && connected
    ? livePeople.map((p) => {
        const a = connected.get(p.personId);
        return { person: { personId: p.personId, name: p.name }, ...(a ? { account: a } : {}) };
      })
    : [];
  return {
    people,
    ...(app ? { app } : {}),
    ...(mine ? { me: mine } : {}),
    authorizeUrl: `${deps.endpoints.web}/login/oauth/authorize`,
    permissions: GITHUB_APP_PERMISSIONS.map(([k, v]) => [k, v] as [string, string]),
  };
}

export async function githubAppTest(deps: Deps, { caller, team, service }: Omit<Call, "tx">) {
  requireAdministrator(caller);
  const app = await failing(() => testApp(deps, service, team));
  if (!app) throw noneYet(deps);
  return { app };
}

export async function githubAppRemove(deps: Deps, { caller, team, service }: Omit<Call, "tx">) {
  requireAdministrator(caller);
  // The installations stay on GitHub, where whoever administers each account uninstalls it; people's connections stay
  // too, being fleetd's App's and not the team's.
  // Every token it handed out is cut off with it (./handed.ts): never handed again, taken out of each lead's computer
  // at its holder's next beat, taken back from the orders' agents here, and revoked at GitHub here, so no copy of one
  // works; what GitHub doesn't revoke now, the job `github.revoke` tries again.
  const gone = deps.app ? await service.db.transaction(team, (tx) => unbind(tx, service.clock.now())) : [];
  await withdrawAll(deps, service, team);
  await revokeCut(deps, service, team);
  const own = deps.app?.own;
  if (own) {
    await own.forget(service, team);
    return { settingsUrl: own.settingsUrl };
  }
  const first = gone[0];
  if (!first) throw noneYet(deps);
  return { settingsUrl: installSettingsUrl(deps, first.account, first.account_type, Number(first.installation_id)) };
}

export async function githubConnect(deps: Deps, { caller, team, service }: Omit<Call, "tx">, input: unknown) {
  const person = me(caller);
  const code = field(input, "code", CODE);
  // Absent for the sign-in GitHub opens itself right after an install, which has no challenge; GitHub refuses a code
  // whose sign-in began with one unless its verifier comes too.
  const verifier = optional(input, "codeVerifier", /^[A-Za-z0-9._~-]{43,128}$/);
  const redirect = field(input, "redirectUri", /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/github\/callback$/);
  const acct = await failing(() => connect(deps, service, team, person.personId, code, verifier, redirect));
  return { me: acct, next: "The PRs agents open for your orders open as you from their next turn." };
}

export async function githubDisconnect(deps: Deps, { caller, team, service }: Omit<Call, "tx">) {
  const person = me(caller);
  const revoked = await failing(() => disconnect(deps, service, team, person));
  // Their open orders' agents no longer hold it.
  await withdrawPerson(deps, service, team, person.personId);
  // And the tokens narrowed from theirs, at once (the job would within moments).
  await revokeCut(deps, service, team).catch((error: unknown) => console.warn(`github: a disconnected person's tokens not revoked yet: ${(error as Error).message}`));
  return { revoked };
}
