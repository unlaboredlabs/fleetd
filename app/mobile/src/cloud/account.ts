// Sign in to fleetd cloud (hosted-plan §4, cloud-plan §8), as the desktop's (app/desktop/src/main/cloud/account.ts)
// but for a phone: WorkOS's sign-in page with PKCE in the system's auth session (ASWebAuthenticationSession on iOS,
// never a web view of the app's), back on fleetd://signin/callback, then one call to the accounts service
// (contracts: Accounts.json), which redeems WorkOS's code itself and answers the person's teams, each with its address
// and a one-time pairing code, and apart from them each invitation they haven't answered. Before anything pairs, the
// person is shown who signed in ("Signed in as <email>", Not you? Sign out) and asked about each invitation, Join or
// Not now (decision hosted.invites-need-accept): finish then sends each team's code to that team's own POST /pair, as
// a typed one does (hub/pair.ts), joins each invitation chosen (POST ACCOUNTS_ACCEPT_PATH) and pairs it the same way,
// and each key is kept as any hub's (vault.ts); a key it replaces, and a previous account's teams, are revoked there
// as Sign out does. The app keeps the email and WorkOS's session id, never a WorkOS token, and never the verifier.
// Sign out forgets the account on the phone at once, then drops this phone's key on each of the account's hubs and
// ends the session in the background, each a few short tries, so a slow or lost link never holds the person up. App Review signs in without
// WorkOS's page (D737): its address and fixed code go to ACCOUNTS_DEMO_SIGN_IN_PATH, which answers as the sign-in does,
// and everything after is the same. New Workspace (Settings' Workspaces) asks one of the account's workspaces, with this
// phone's key there, for a new empty one of the person's own (ACCOUNTS_WORKSPACES_PATH), and pairs it as a sign-in's.
// Paired into more than one workspace, fleetd's own picker asks which to open (the web's, decision hosted.web-app),
// each read with this phone's new key there (ACCOUNTS_TEAM_INFO_PATH), the one used last preselected.
//
// The phone's own code, not the desktop's: that one listens on a loopback port with node:http and checks with zod,
// neither of which the phone has. The contract's paths and shapes are shared (desktop.ts).
import { sha256 } from "@noble/hashes/sha2.js";
import {
  ACCOUNTS_ACCEPT_PATH,
  ACCOUNTS_APP_ACCOUNT_DELETE_PATH,
  ACCOUNTS_APP_ACCOUNT_PATH,
  ACCOUNTS_APP_REDIRECT,
  ACCOUNTS_DEMO_SIGN_IN_PATH,
  ACCOUNTS_SIGN_IN_PATH,
  ACCOUNTS_SIGN_OUT_PATH,
  ACCOUNTS_TEAM_INFO_PATH,
  ACCOUNTS_TEAM_PATH,
  ACCOUNTS_WORKSPACES_PATH,
  madeTeam,
  orderedWorkspaces,
  preselected,
  readAccepted,
  readSignIn,
  readTeamInfo,
  teamOrigin,
  type AccountsDemoSignInInput,
  type AccountsInvitation,
  type AccountsSignInInput,
  type AccountsTeam,
  type PairFailure,
  type SignedIn,
  type TeamInfo,
} from "../desktop";
import { call as teamCall } from "../billing";
import { pair, type Fetch, type Paired } from "../hub/pair";
import { signOut, withHub, type HubLink } from "../push";
import { toBase64, utf8Encode } from "../seal";
import type { CloudConfig } from "./config";
import { readPreview, type AccountPreview } from "../../../desktop/src/shared/legal";

const CALL_TIMEOUT_MS = 20_000;

/**
 * A hub this phone keeps a key for; `cloud`, one of the account's teams, which sign-out drops; `invited`, a team the
 * person didn't make (the service's word at the last sign-in), whose chats list never says to connect a computer to it.
 */
export type KeptHub = Paired & { readonly cloud?: true; readonly invited?: true };

/**
 * The hub shown as it says it is: a fleetd cloud team paired with a code is the cloud's too, as its hub_info's `leftOut`
 * says (only fleetd cloud leaves tools out), so its Team header, Billing and fleetd's computers show as on a team that
 * came with the account. The hubs kept stay as they are: signing in or out never drops a key the account didn't bring.
 */
export const shownHub = (hub: KeptHub, leftOut: readonly string[]): KeptHub => (hub.cloud === true || leftOut.length === 0 ? hub : { ...hub, cloud: true });

/** What the app keeps of a sign-in. */
export interface SavedAccount {
  readonly email: string;
  readonly sessionId: string;
}

/** How the system's auth session ended: back at the redirect with its URL, or closed (`cancel`, `dismiss`). */
export type AuthResult = { readonly type: "success"; readonly url: string } | { readonly type: string; readonly url?: undefined };

export interface SignInPorts {
  readonly config: CloudConfig;
  /** A development build: a stand-in's http://127.0.0.1 addresses count. */
  readonly local: boolean;
  readonly fetch: Fetch;
  /** Opens `url` in the system's auth session, which ends when the page goes to `redirect`. */
  readonly authSession: (url: string, redirect: string) => Promise<AuthResult>;
  readonly random: (bytes: number) => Uint8Array;
  readonly deviceName: string;
}

/** One team of the account's, and its key, or why this phone got none. */
export type TeamOutcome = { readonly name: string; readonly ok: true; readonly hub: KeptHub } | { readonly name: string; readonly ok: false; readonly failure: PairFailure };

/** Back from the page: the service's answer, held until the person says it's them; nothing is paired yet. */
export type Arrived = { readonly ok: true; readonly answer: SignedIn } | { readonly ok: false; readonly cancelled: true } | { readonly ok: false; readonly cancelled?: undefined; readonly failure: PairFailure };

/** How a sign-in ended. Cancelled ends quietly: the person closed the page, or said it wasn't them. */
export type SignInOutcome =
  | { readonly ok: true; readonly account: SavedAccount; readonly teams: readonly TeamOutcome[]; readonly picked?: string | undefined }
  | { readonly ok: false; readonly cancelled: true }
  | { readonly ok: false; readonly cancelled?: undefined; readonly failure: PairFailure };

const failed = (code: string, message: string, fix?: string): { ok: false; failure: PairFailure } => ({ ok: false, failure: fix === undefined ? { code, message } : { code, message, fix } });

const OFFLINE_FAILURE: PairFailure = { code: "offline", message: "This phone can't reach fleetd.", fix: "Check your connection, then sign in again." };

const base64url = (bytes: Uint8Array): string => toBase64(bytes).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");

/** A PKCE pair (RFC 7636): 32 random bytes as the verifier, its SHA-256 as the S256 challenge. */
export const pkce = (random: (bytes: number) => Uint8Array): { verifier: string; challenge: string } => {
  const verifier = base64url(random(32));
  return { verifier, challenge: base64url(sha256(utf8Encode(verifier))) };
};

/** WorkOS's sign-in page for this app, with PKCE and the app's redirect. `max_age=0` (WorkOS's documented way) and
 * `prompt=login` make AuthKit ask every time: without them, a browser already signed in to AuthKit came straight back
 * to fleetd:// with a code, no page shown. */
export const authorizeUrl = (config: CloudConfig, p: { challenge: string; state: string }): string => {
  const q: Array<[string, string]> = [
    ["client_id", config.clientId],
    ["redirect_uri", ACCOUNTS_APP_REDIRECT],
    ["response_type", "code"],
    ["provider", "authkit"],
    ["prompt", "login"],
    ["max_age", "0"],
    ["state", p.state],
    ["code_challenge", p.challenge],
    ["code_challenge_method", "S256"],
  ];
  return `${config.authorizeUrl}?${q.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`;
};

/** A URL's query, by hand: React Native's URL has no searchParams. A malformed part is skipped. */
export const queryOf = (url: string): ReadonlyMap<string, string> => {
  const params = new Map<string, string>();
  const query = url.split("#")[0]?.split("?").slice(1).join("?") ?? "";
  for (const part of query.split("&")) {
    const at = part.indexOf("=");
    if (at <= 0) continue;
    try {
      params.set(decodeURIComponent(part.slice(0, at)), decodeURIComponent(part.slice(at + 1).replace(/\+/gu, " ")));
    } catch {
      // Not ours to read.
    }
  }
  return params;
};

/** A POST of JSON with a timeout: React Native has no AbortSignal.timeout. Throws when it gets no answer. */
const post = async (fetch: Fetch, url: string, body: unknown, key?: string, timeoutMs = CALL_TIMEOUT_MS): Promise<Response> => {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const headers = { "content-type": "application/json", ...(key === undefined ? {} : { authorization: `Bearer ${key}` }) };
    return await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: abort.signal, redirect: "error" });
  } finally {
    clearTimeout(timer);
  }
};

const readJson = async (response: Response): Promise<unknown> => {
  try {
    return (await response.json()) as unknown;
  } catch {
    return undefined;
  }
};

const text = (v: unknown, max: number): v is string => typeof v === "string" && v !== "" && v.length <= max;

/** A refusal in the service's words, else its status. */
const refusal = (json: unknown, status: number): { ok: false; failure: PairFailure } => {
  const { code, message, fix } = (typeof json === "object" && json !== null ? json : {}) as Record<string, unknown>;
  return typeof code === "string" && text(message, 500)
    ? { ok: false, failure: text(fix, 500) ? { code, message, fix } : { code, message } }
    : { ok: false, failure: { code: "", message: `fleetd's sign-in answered HTTP ${String(status)}.`, fix: "Try again in a moment." } };
};

const UNREADABLE: PairFailure = { code: "", message: "fleetd's sign-in answered in a way this app doesn't understand.", fix: "Update the app, then sign in again." };

/** The questions after the page, each the person's answer: it's them, and each invitation joined or not. */
export interface AfterSignInAsk {
  /** "Signed in as <email>", with Not you? Sign out: false is Sign out. */
  readonly signedInAs: (email: string) => Promise<boolean>;
  /** "<invitedBy> invited you to <name>", Join or Not now: true is Join. */
  readonly invitation: (invitation: AccountsInvitation) => Promise<boolean>;
  /**
   * No team yet (every invitation passed on, none of their own, or removed from theirs): Make a Team, Not Now, or
   * Delete Account through `account`; true makes one, "deleted" once the account is gone.
   */
  readonly makeTeam?: (email: string, account: HeldAccount) => Promise<boolean | "deleted">;
  /**
   * Paired into more than one workspace: fleetd's own picker, `list` in the pickers' order and `picked` the one
   * preselected (the one used last); the hub to open, or undefined to keep `picked`.
   */
  readonly pickWorkspace?: (email: string, list: readonly WorkspaceChoice[], picked: string | undefined) => Promise<string | undefined>;
}

/** One of the account's workspaces as the picker after sign-in lists it: the hub it's paired as, and what it is. */
export type WorkspaceChoice = TeamInfo & { readonly hub: string };

const hostOf = (origin: string): string => {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
};

/**
 * Each workspace read with this phone's key there (GET ACCOUNTS_TEAM_INFO_PATH), in the pickers' order; one that
 * can't be read still lists, by the name and address the phone has.
 */
export const workspaceChoices = async (fetch: Fetch, hubs: readonly KeptHub[]): Promise<WorkspaceChoice[]> =>
  orderedWorkspaces(
    await Promise.all(
      hubs.map(async (h): Promise<WorkspaceChoice> => {
        const got = await teamCall(fetch, h, "GET", ACCOUNTS_TEAM_INFO_PATH);
        const info = got.ok ? readTeamInfo(got.value) : null;
        return { ...(info ?? { name: h.hubName }), hub: h.hub, address: info?.address ?? hostOf(h.hub) };
      }),
    ),
  );

/** The picker, asked once more than one workspace paired: the sign-in's outcome with the one chosen to open. */
export const pickAfterSignIn = async (fetch: Fetch, ask: AfterSignInAsk, out: SignInOutcome & { ok: true }): Promise<SignInOutcome & { ok: true }> => {
  const paired = out.teams.flatMap((t) => (t.ok ? [t.hub] : []));
  if (ask.pickWorkspace === undefined || paired.length < 2) return out;
  const list = await workspaceChoices(fetch, paired);
  const chosen = await ask.pickWorkspace(out.account.email, list, preselected(list, (w) => w.hub === out.picked)?.hub).catch(() => undefined);
  return chosen === undefined || !list.some((w) => w.hub === chosen) ? out : { ...out, picked: chosen };
};

/** Delete Account for one signed in with no workspace: asked with the sign-in's make value, as no workspace key can. */
export interface HeldAccount {
  readonly preview: () => Promise<{ ok: true; value: AccountPreview } | { ok: false; failure: PairFailure }>;
  /** The account deleted, `email` typed back; null once done, else the cloud's refusal. */
  readonly remove: (email: string) => Promise<PairFailure | null>;
}

/** The held sign-in's Delete Account (ACCOUNTS_APP_ACCOUNT_PATH, ACCOUNTS_APP_ACCOUNT_DELETE_PATH). */
const heldAccount = (ports: SignInPorts, make: string): HeldAccount => {
  const ask = async (path: string, body: unknown): Promise<{ ok: true; json: unknown } | { ok: false; failure: PairFailure }> => {
    let response: Response;
    try {
      response = await post(ports.fetch, `${ports.config.accountsUrl}${path}`, body);
    } catch {
      return { ok: false, failure: OFFLINE_FAILURE };
    }
    const json = await readJson(response);
    return response.ok ? { ok: true, json } : refusal(json, response.status);
  };
  return {
    preview: async () => {
      const got = await ask(ACCOUNTS_APP_ACCOUNT_PATH, { make });
      if (!got.ok) return got;
      const preview = readPreview(got.json);
      return preview === null ? { ok: false, failure: UNREADABLE } : { ok: true, value: preview };
    },
    remove: async (email) => {
      const got = await ask(ACCOUNTS_APP_ACCOUNT_DELETE_PATH, { make, email: email.trim() });
      return got.ok ? null : got.failure;
    },
  };
};

/** Asks who signed in, then about each invitation in turn; null when it isn't them. */
export const askAfterSignIn = async (ask: AfterSignInAsk, answer: SignedIn): Promise<number[] | null> => {
  if (!(await ask.signedInAs(answer.email))) return null;
  const join: number[] = [];
  for (const [at, invitation] of answer.invitations.entries()) if (await ask.invitation(invitation)) join.push(at);
  return join;
};

/** A whole sign-in: the page, who signed in and each invitation asked, then a key per team and per invitation joined. */
export const signInAsking = async (ports: SignInPorts, ask: AfterSignInAsk, review?: { email: string; code: string }): Promise<SignInOutcome> => {
  const arrived = review === undefined ? await signIn(ports) : await reviewSignIn(ports, review);
  if (!arrived.ok) return arrived;
  const join = await askAfterSignIn(ask, arrived.answer).catch(() => null);
  if (join === null) {
    void endSession(ports.fetch, ports.config, arrived.answer.sessionId);
    return { ok: false, cancelled: true };
  }
  // In no team of their own and joining none: a team of their own, if they want one, or the account deleted.
  const { make: value } = arrived.answer;
  const make = join.length === 0 && value !== undefined && ask.makeTeam !== undefined ? await ask.makeTeam(arrived.answer.email, heldAccount(ports, value)).catch(() => false) : false;
  if (make === "deleted") {
    void endSession(ports.fetch, ports.config, arrived.answer.sessionId);
    return { ok: false, cancelled: true };
  }
  const out = await finish(ports, arrived.answer, join, make);
  return out.ok ? pickAfterSignIn(ports.fetch, ask, out) : out;
};

/** The browser's part and the service's answer, held for the questions: nothing is paired yet. */
export const signIn = async (ports: SignInPorts): Promise<Arrived> => {
  const { verifier, challenge } = pkce(ports.random);
  const state = base64url(ports.random(16));
  let result: AuthResult;
  try {
    result = await ports.authSession(authorizeUrl(ports.config, { challenge, state }), ACCOUNTS_APP_REDIRECT);
  } catch {
    return failed("", "The sign-in page didn't open.", "Try again in a moment.");
  }
  if (result.type !== "success" || result.url === undefined) return { ok: false, cancelled: true };
  const back = queryOf(result.url);
  // Only the answer to the page this app opened: another app or page can open fleetd://signin/callback too.
  if (back.get("state") !== state) return failed("state", "This sign-in didn't come back from the page this app opened, so it was refused.", "Sign in again.");
  const code = back.get("code") ?? "";
  if (code === "") {
    // WorkOS's own cancel on its page comes back as an error, not as the session closing.
    if (back.get("error") === "access_denied") return { ok: false, cancelled: true };
    return failed("refused", "The sign-in page came back without signing you in.", "Nothing was changed. Sign in again.");
  }
  return exchange(ports, { code, codeVerifier: verifier, redirectUri: ACCOUNTS_APP_REDIRECT, deviceName: ports.deviceName });
};

/** App Review's sign-in with the demo address and code instead of the page, its answer held as the sign-in's. */
export const reviewSignIn = (ports: SignInPorts, typed: { email: string; code: string }): Promise<Arrived> =>
  exchange(ports, { email: typed.email.trim(), code: typed.code.trim(), deviceName: ports.deviceName }, ACCOUNTS_DEMO_SIGN_IN_PATH);

/** The accounts service's answer, held: nothing pairs before the person has said it's them. */
const exchange = async (ports: SignInPorts, body: AccountsSignInInput | AccountsDemoSignInInput, path = ACCOUNTS_SIGN_IN_PATH): Promise<Arrived> => {
  let response: Response;
  try {
    response = await post(ports.fetch, `${ports.config.accountsUrl}${path}`, body);
  } catch {
    return { ok: false, failure: OFFLINE_FAILURE };
  }
  const json = await readJson(response);
  if (!response.ok) return refusal(json, response.status);
  const answer = readSignIn(json);
  if (answer === null) return { ok: false, failure: UNREADABLE };
  // No workspace, no invitation and none to make: nothing to sign in to. With a make value (one removed from theirs,
  // or new), No Workspace Yet offers to make one, or to delete the account.
  if (answer.teams.length === 0 && answer.invitations.length === 0 && answer.make === undefined) {
    void endSession(ports.fetch, ports.config, answer.sessionId);
    return { ok: false, failure: { code: "", message: "No workspace of this account could be connected." } };
  }
  return { ok: true, answer };
};

/**
 * It's them: a key from each team's /pair, and from each invitation at `join` once the service has joined it. With
 * nothing paired, the session ends.
 */
export const finish = async (ports: SignInPorts, answer: SignedIn, join: readonly number[], make = false): Promise<SignInOutcome> => {
  const teams: TeamOutcome[] = [];
  for (const team of answer.teams) teams.push(await pairTeam(ports, team, !madeTeam(team, false)));
  if (make && answer.make !== undefined) {
    const made = await call(ports, ACCOUNTS_TEAM_PATH, { make: answer.make });
    teams.push(made.ok ? await pairTeam(ports, made.team, !madeTeam(made.team, false)) : { name: "Your workspace", ok: false, failure: made.failure });
  }
  for (const at of join) {
    const invitation = answer.invitations[at];
    if (invitation === undefined) continue;
    const joined = await call(ports, ACCOUNTS_ACCEPT_PATH, { accept: invitation.accept });
    teams.push(joined.ok ? await pairTeam(ports, joined.team, !madeTeam(joined.team, true)) : { name: invitation.name, ok: false, failure: joined.failure });
  }
  if (!teams.some((t) => t.ok)) {
    void endSession(ports.fetch, ports.config, answer.sessionId);
    const first = teams[0];
    if (first === undefined) return failed("none_joined", "You didn't join a workspace, so you aren't signed in.", "Sign in again when you want to join it.");
    return first.ok ? failed("", "No workspace of this account could be connected.") : { ok: false, failure: first.failure };
  }
  // The team used last (AccountsSignInOutput.picked), by its hub's address: the app shows it first.
  const pick = answer.picked === undefined ? undefined : answer.teams.find((t) => t.id === answer.picked);
  const picked = pick === undefined ? null : teamOrigin(pick.url, ports.config.accountsUrl, ports.local);
  return { ok: true, account: { email: answer.email, sessionId: answer.sessionId }, teams, ...(picked === null ? {} : { picked }) };
};

/** The service joins an invitation the person chose (accept) or makes their own team (team), and answers the team with its pairing code. */
const call = async (ports: SignInPorts, path: string, body: { accept: string } | { make: string }): Promise<{ ok: true; team: AccountsTeam } | { ok: false; failure: PairFailure }> => {
  let response: Response;
  try {
    response = await post(ports.fetch, `${ports.config.accountsUrl}${path}`, body);
  } catch {
    return { ok: false, failure: OFFLINE_FAILURE };
  }
  const json = await readJson(response);
  if (!response.ok) return refusal(json, response.status);
  const team = readAccepted(json);
  return team === null ? { ok: false, failure: UNREADABLE } : { ok: true, team };
};

/** What New Workspace needs of a sign-in's ports: no page opens. */
export type WorkspacePorts = Pick<SignInPorts, "config" | "local" | "fetch" | "deviceName">;

/**
 * A new empty workspace of the person's own, asked on `on` (one of the account's, its key saying who asks), named
 * `name` or, empty, as the cloud names a first one; paired as a sign-in's team of their own. The cloud's refusal (the
 * most one person may make, too many new ones from this address) comes back as written.
 */
export const makeWorkspace = async (ports: WorkspacePorts, on: KeptHub, name: string): Promise<TeamOutcome> => {
  const named = name.trim();
  let response: Response;
  try {
    response = await post(ports.fetch, `${on.hub}${ACCOUNTS_WORKSPACES_PATH}`, named === "" ? {} : { name: named }, on.key);
  } catch {
    return { name: named, ok: false, failure: { code: "offline", message: `Can't reach ${on.hubName}.`, fix: "Check your connection, then try again." } };
  }
  const json = await readJson(response);
  if (!response.ok) {
    // The cloud's refusal in its words; a status alone is the workspace's, not the sign-in's.
    const said = text((json as { message?: unknown } | undefined)?.message, 500);
    const failure: PairFailure = said ? refusal(json, response.status).failure : { code: "", message: `${on.hubName} answered HTTP ${String(response.status)}.`, fix: "Try again in a minute." };
    return { name: named, ok: false, failure };
  }
  const team = readAccepted(json);
  return team === null ? { name: named, ok: false, failure: UNREADABLE } : pairTeam(ports, team, false);
};

const pairTeam = async (ports: WorkspacePorts, team: AccountsTeam, invited: boolean): Promise<TeamOutcome> => {
  const name = team.name;
  const origin = teamOrigin(team.url, ports.config.accountsUrl, ports.local);
  if (origin === null) return { name, ok: false, failure: { code: "", message: `${name}'s address isn't one this app connects to.`, fix: "Update the app, then sign in again." } };
  const paired = await pair(ports.fetch, origin, team.pairingCode, ports.deviceName);
  if (!paired.ok) {
    // /pair's own words assume a hub of your own; a team's code comes from signing in.
    const failure: PairFailure =
      paired.failure.code === ""
        ? { code: "offline", message: `Can't reach ${name}.`, fix: "Check your connection, then sign in again." }
        : { code: paired.failure.code, message: `${name} refused this phone's code.`, fix: "Sign in again for a new code." };
    return { name, ok: false, failure };
  }
  // The account's name for it, as its people named it; /pair's names it after its address (a slug like sweep-5).
  const hubName = name.trim() === "" ? paired.paired.hubName : name;
  return { name, ok: true, hub: { ...paired.paired, hubName, cloud: true, ...(invited ? { invited: true as const } : {}) } };
};

/** Ends WorkOS's session; the service answers 204 whatever it was, and a phone offline leaves it to run out. */
export const endSession = async (fetch: Fetch, config: CloudConfig, sessionId: string): Promise<void> => {
  await post(fetch, `${config.accountsUrl}${ACCOUNTS_SIGN_OUT_PATH}`, { sessionId }).catch(() => undefined);
};

/** The hub to show after a sign-in: the one chosen on the picker, else the team used last, else the first team. */
export const shownAfterSignIn = (hubs: readonly KeptHub[], picked: string | undefined): KeptHub | null =>
  (picked === undefined ? undefined : hubs.find((h) => h.cloud === true && h.hub === picked)) ?? hubs.find((h) => h.cloud === true) ?? null;

/**
 * What shows once the hub shown goes (Disconnect, a refused key): the next one kept, or the pairing screens (null). A
 * refused hub paired again from its own link goes to the pairing screens whatever else is kept, so the link's code pairs
 * it there rather than another hub showing instead. `hubs`: those kept, without the one gone.
 */
export const afterForget = (kept: readonly KeptHub[], gone: string | undefined, pairAgain: boolean): { next: KeptHub | null; hubs: KeptHub[] } => {
  const hubs = kept.filter((h) => h.hub !== gone);
  return { next: pairAgain ? null : (hubs[0] ?? null), hubs };
};

/**
 * The hubs kept once signed in: the person's own hubs stay, the account's teams replace any it had before. `dropped`,
 * each hub whose key goes: a team's key a new one replaces, and the earlier teams this sign-in didn't bring.
 */
export const afterSignIn = (kept: readonly KeptHub[], teams: readonly TeamOutcome[]): { hubs: KeptHub[]; dropped: KeptHub[] } => {
  const fresh = teams.flatMap((t) => (t.ok ? [t.hub] : []));
  const origins = new Set(fresh.map((h) => h.hub));
  const stays = (h: KeptHub) => h.cloud !== true && !origins.has(h.hub);
  return { hubs: [...kept.filter(stays), ...fresh], dropped: kept.filter((h) => !stays(h)) };
};

/**
 * Each dropped key revoked on its hub, as Sign out does, from memory: the app forgets it at once, and a hub that
 * can't be reached doesn't hold up the sign-in. Resolves with the names of the hubs that couldn't be told.
 */
export const revokeDropped = async (revoke: (hub: KeptHub) => Promise<boolean>, dropped: readonly KeptHub[]): Promise<string[]> => {
  const done = await Promise.all(dropped.map((h) => revoke(h).catch(() => false)));
  return dropped.filter((_, i) => done[i] !== true).map((h) => h.hubName);
};

export interface SignOutPorts {
  readonly config: CloudConfig | null;
  readonly fetch: Fetch;
  /** Drops this phone's key on `hub`, within SIGN_OUT_TRY_MS: true once the hub no longer takes it. */
  readonly revoke: (hub: KeptHub) => Promise<boolean>;
  /** Waits between tries; setTimeout's unless a test plays the clock. */
  readonly wait?: (ms: number) => Promise<void>;
}

/** How long one try of sign-out's cleanup may take on the network: a link up and its calls, or the session's end. */
export const SIGN_OUT_TRY_MS = 5_000;
/** The pauses between a cleanup's tries: three tries in all, over about half a minute at the most. */
export const SIGN_OUT_RETRY_MS: readonly number[] = [1_000, 4_000];

/** `attempt` again after each pause until it says it's done; false when the last try didn't, never a throw. */
const tries = async (attempt: () => Promise<boolean>, wait: (ms: number) => Promise<void>): Promise<boolean> => {
  for (let i = 0; ; i++) {
    if (await attempt().catch(() => false)) return true;
    const pause = SIGN_OUT_RETRY_MS[i];
    if (pause === undefined) return false;
    await wait(pause);
  }
};

/** WorkOS's session ended by the accounts service: true once it answered (any answer but a server's error). */
const endSessionOnce = async (fetch: Fetch, config: CloudConfig, sessionId: string): Promise<boolean> =>
  (await post(fetch, `${config.accountsUrl}${ACCOUNTS_SIGN_OUT_PATH}`, { sessionId }, undefined, SIGN_OUT_TRY_MS)).status < 500;

/**
 * Sign out, the account's part: answers at once with the hubs this phone keeps (the person's own), so the app forgets
 * the account and its teams before anything goes on the network. `cleanup` then drops this phone's key on each of the
 * account's hubs, every one kept, not only the one shown, and ends WorkOS's session, all at once, each a few short tries
 * (tries' pauses SIGN_OUT_RETRY_MS). It only ever uses what it was handed, never what the phone keeps, so a sign-in
 * meanwhile is untouched. It resolves with each team whose hub couldn't be told (`kept`, sorted), which keeps this phone
 * in its Devices, and never rejects.
 */
export const signOutAll = (
  ports: SignOutPorts,
  account: SavedAccount | null,
  hubs: readonly KeptHub[],
): { readonly hubs: KeptHub[]; readonly cleanup: Promise<{ readonly kept: string[] }> } => {
  const teams = hubs.filter((h) => h.cloud === true);
  const wait = ports.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const { config } = ports;
  const cleanup = Promise.all([
    Promise.all(teams.map((h) => tries(() => ports.revoke(h), wait))),
    account === null || config === null ? Promise.resolve(true) : tries(() => endSessionOnce(ports.fetch, config, account.sessionId), wait),
  ]).then(([revoked]) => ({ kept: teams.filter((_, i) => !revoked[i]).map((h) => h.hubName).sort() }));
  return { hubs: hubs.filter((h) => h.cloud !== true), cleanup };
};

/**
 * This phone's key on a hub, revoked over a link of its own (Disconnect's call and sign-out's, with no push
 * registration: a revoked key's phone gets no more notifications, and a registration removed late could be a new
 * sign-in's, the same token's). True once the hub refuses the key: it closed the link on the revoke, or it no longer
 * took the key. `timeoutMs` bounds the link coming up and each call on it.
 */
export const revokeOver = async (link: HubLink, timeoutMs?: number): Promise<boolean> => {
  const r = await withHub(link, (client) => signOut(client, { loadDevice: () => Promise.resolve(null) }, link.key, timeoutMs), timeoutMs);
  return r.ok ? r.value.ok : r.error.code === "unauthorized";
};

/**
 * A team of fleetd cloud with nothing to run agents on yet, which the chats list says how to set up: no computer, and no
 * hosted provider (whose runner would be a machine of the hub's). A phone runs no join line or key field: a desktop job.
 * Only for the person who made it: never a team they were invited to, nor one whose hub says they aren't its owner (a
 * member paired with a code, which no sign-in marked `invited`), who see No Chats Yet.
 */
export const needsComputer = (
  hub: KeptHub,
  s: { readonly projects: Readonly<Record<string, unknown>> | undefined; readonly machines: readonly unknown[]; readonly meRole?: string | undefined },
): boolean =>
  hub.cloud === true &&
  hub.invited !== true &&
  (s.meRole === undefined || s.meRole === "owner") &&
  s.projects !== undefined &&
  Object.keys(s.projects).length === 0 &&
  s.machines.length === 0;
