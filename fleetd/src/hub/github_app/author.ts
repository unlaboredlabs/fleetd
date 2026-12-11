// The commit author of a self-hosted workspace's agents, from the GitHub account linked through the workspace's App:
// `login <id+login@users.noreply.github.com>`, GitHub's own private address for that account. It lives in the
// workspace's setup.json (`gitIdentity`), which `fleetd init` writes into each node's unit, and the hub tells each
// linked node as it links and whenever it changes (node/actions/git_identity.ts), so the next session commits as it.
//
// It replaces only an author that was derived (`gitIdentityDerived`: from git's config or a neutral default) and isn't
// a GitHub account's already, or none at all; never one the person set with `fleetd init --git-identity`. A hub with no
// setup.json (fleetd cloud, a test's) has no author to keep: nothing is written or told.
import { type GitIdentity, isNoreply, readSetup, type SetupState, writeSetup } from "../../cli/common.ts";
import type { GithubAccount } from "../../shared/contracts.ts";
import { CAP_GIT_IDENTITY } from "../../shared/node_link.ts";
import type { Hub } from "../api/hub.ts";
import { link } from "../link/index.ts";
import { store } from "../store/hub_store.ts";

/** GitHub's private address for the account: `id+login@users.noreply.github.com`, or `login@…` with no id known. */
export function noreplyIdentity(account: Pick<GithubAccount, "login" | "userId">): GitIdentity {
  const local = account.userId > 0 ? `${account.userId}+${account.login}` : account.login;
  return { name: account.login, email: `${local}@users.noreply.github.com` };
}

/** Whether the linked account's author takes the place of `state`'s: none yet, or one derived that isn't GitHub's. */
export function replaces(state: Pick<SetupState, "gitIdentity" | "gitIdentityDerived">): boolean {
  if (state.gitIdentity === undefined) return true;
  return state.gitIdentityDerived === true && !isNoreply(state.gitIdentity);
}

/** The author the hub tells its nodes: setup.json's, when it was derived from GitHub. */
export function linkedAuthor(home: string): GitIdentity | undefined {
  let state: SetupState | undefined;
  try {
    state = readSetup(home);
  } catch {
    return undefined;
  }
  const id = state?.gitIdentity;
  return id !== undefined && state?.gitIdentityDerived === true && isNoreply(id) ? id : undefined;
}

/**
 * Makes `account` the workspace's commit author in `home`'s setup.json when `replaces` says it may. The author now in
 * place when it changed, else undefined.
 */
export function adoptAuthor(home: string, account: Pick<GithubAccount, "login" | "userId">): GitIdentity | undefined {
  let state: SetupState | undefined;
  try {
    state = readSetup(home);
  } catch (error) {
    console.warn(`github: commit author not kept: ${(error as Error).message}`);
    return undefined;
  }
  if (state === undefined || !replaces(state)) return undefined;
  const id = noreplyIdentity(account);
  writeSetup(home, { ...state, gitIdentity: id, gitIdentityDerived: true });
  return id;
}

/** Tells `machineIds` (every linked node that takes it, by default) the author `linkedAuthor` reads. */
export function tellAuthor(hub: Hub, machineIds?: string[]): void {
  const identity = linkedAuthor(hub.config.home);
  if (identity === undefined) return;
  const to = machineIds ?? store(hub).machinesList().map((m) => m.machineId);
  for (const m of to) {
    if (!link(hub).can(m, CAP_GIT_IDENTITY)) continue;
    void link(hub)
      .request(m, { t: "node_action", id: "", action: "git_identity", identity }, { waitSec: 15 })
      .catch((e: unknown) => console.info(`github: commit author not told to ${m}: ${(e as Error).message}`));
  }
}

/** A person linked GitHub on the workspace: their account becomes its commit author where it may, and every node hears. */
export function authorFrom(hub: Hub, account: Pick<GithubAccount, "login" | "userId">): GitIdentity | undefined {
  const id = adoptAuthor(hub.config.home, account);
  if (id !== undefined) tellAuthor(hub);
  return id;
}

/** Each node hears the author as it links. */
export function start(hub: Hub): void {
  link(hub).onLinked(({ machineId }) => tellAuthor(hub, [machineId]));
}
