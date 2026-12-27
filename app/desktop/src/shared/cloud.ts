// fleetd cloud's Sign in, as the page sees it (main: src/main/cloud). Only a build given the cloud's accounts address
// and WorkOS client id offers it; any other build is the self-hosted app alone, with nothing of this on screen.
import type { AccountPreview } from "./legal";
import type { AccountsInvite } from "./contracts";
import type { BillingBuy, BillingState, SpendLimit } from "./billing";
import type { SigninState } from "./signin";
import type { ConnectorAnswer } from "./connector";
import type { HubId } from "./hubs";
import type { PairFailure } from "./pairing";
import type { TeamInfo } from "./workspaces";

export interface CloudState {
  /** This build was given the cloud's two values: the first screen offers Sign in beside Use your own hub. */
  readonly available: boolean;
  /** Who is signed in, or null. The app keeps the email and WorkOS's session id, never a WorkOS token. */
  readonly email: string | null;
  /** The domain fleetd cloud's teams live under (`fleetd.dev`), from the build's accounts address; null without one. */
  readonly domain: string | null;
}

/** One team of the account's, and whether this app got its key. */
export type TeamOutcome = { readonly name: string; readonly ok: true } | { readonly name: string; readonly ok: false; readonly failure: PairFailure };

/** A pending invitation to a team, as the page asks about it: "<invitedBy> invited you to <name>". */
export interface Invitation {
  readonly name: string;
  readonly invitedBy: string;
  readonly role: string;
}

/**
 * A sign-in's answer, held in main until the person says it's them: who signed in, and each invitation to ask about,
 * by its place in this list. Nothing is connected yet.
 */
export interface Arrival {
  readonly email: string;
  readonly invitations: ReadonlyArray<Invitation>;
  /** In no team of their own (they came by an invitation): passing on every invitation, they may make one. */
  readonly canMake?: true | undefined;
}

/** How the browser's part of a sign-in ended. Cancelled ends quietly: the person pressed Cancel, or started another. */
export type SignInOutcome =
  | { readonly ok: true; readonly arrival: Arrival }
  | { readonly ok: false; readonly cancelled: true }
  | { readonly ok: false; readonly cancelled?: undefined; readonly failure: PairFailure };

/** How a sign-in ended once the person said it's them: the account's teams and the invitations joined, each connected or not. */
export type FinishOutcome =
  | {
      readonly ok: true;
      readonly email: string;
      readonly teams: ReadonlyArray<TeamOutcome>;
      /** The hub of the team the person used last (AccountsSignInOutput.picked), which the app shows first and its workspace picker preselects. */
      readonly picked?: HubId | undefined;
    }
  | { readonly ok: false; readonly failure: PairFailure };

/** Signed out. `kept` names each team whose hub couldn't be told to drop this device's key (it was offline). */
export interface SignOutOutcome {
  /** The web app's sign-out didn't reach fleetd cloud: the session goes on, and the person is told why. */
  readonly failure?: PairFailure;
}

/**
 * Whether a workspace takes a move now: `yes` it's empty; `has_data` it has bots or data; `busy` another move into it
 * runs; `not_owner` this person isn't its owner; `signed_out` this app's key there no longer works; `offline` it
 * couldn't be reached.
 */
export type MoveTakes = "yes" | "has_data" | "busy" | "not_owner" | "signed_out" | "offline";

/** One of the person's cloud workspaces in this app, as Move to the cloud lists it: the picker's row and its answer. */
export interface MoveTarget extends TeamInfo {
  readonly hub: HubId;
  readonly takes: MoveTakes;
  /** The room it has for a moved workspace, when it says. */
  readonly maxBytes?: number;
}

/** One of the account's workspaces as the picker after sign-in lists it: its hub here and what it is. */
export interface WorkspaceChoice extends TeamInfo {
  readonly hub: HubId;
}

/** The move handed to the hub that moves (it does the rest), or why not. */
export type MoveOutcome = { readonly ok: true } | { readonly ok: false; readonly message: string };

/** Connect this computer: a terminal opened with the join line, or why not and the line to run. */
export type ConnectComputerOutcome = { readonly ok: true; readonly terminal: string } | { readonly ok: false; readonly message: string };

/** An invite by email, as Invite asks for one: the role is member or admin (owners are made from People, by an owner). */
export interface InviteRequest {
  readonly email: string;
  readonly role: "member" | "admin";
}

/** A team's open invites by email (only a hub that came with the account, asked by an owner's or admin's device). */
export type InvitesOutcome = { readonly ok: true; readonly invites: ReadonlyArray<AccountsInvite> } | { readonly ok: false; readonly failure: PairFailure };

/** An invite sent: fleetd cloud had WorkOS email the person. Or the team's refusal, in its words. */
export type InviteOutcome = { readonly ok: true; readonly invite: AccountsInvite } | { readonly ok: false; readonly failure: PairFailure };

/**
 * Install fleetd's GitHub App on a cloud team: GitHub's install page, as the team answered it, opened in the browser;
 * or why not. `connectFirst`: the person's own GitHub isn't connected yet, which the team needs before it hands out the
 * page.
 */
export type InstallGithubOutcome = { readonly ok: true } | { readonly ok: false; readonly connectFirst?: true; readonly failure: PairFailure };

/** fleetd's GitCafe or Origin install page opened in the browser, or the team's refusal. */
export type InstallHostOutcome = { readonly ok: true } | { readonly ok: false; readonly failure: PairFailure };

/** Open on your phone's QR code on a cloud team: its link, good once until `expiresAt`; or why not, in the team's words. */
export type PhoneLinkOutcome = { readonly ok: true; readonly link: string; readonly expiresAt: string } | { readonly ok: false; readonly failure: PairFailure };

/** A repository fleetd cloud's GitHub App reaches for a team (GITHUB_REPOS_PATH). */
export interface CloudRepo {
  readonly owner: string;
  readonly name: string;
  readonly fullName: string;
  readonly private: boolean;
  /** ISO time of its last push; none for a repository never pushed to. */
  readonly pushedAt?: string | undefined;
  readonly cloneUrl: string;
}

/** The team's repositories, newest push first; `none` while the App isn't installed on any. */
export type GithubReposOutcome =
  | { readonly ok: true; readonly repos: readonly CloudRepo[]; readonly truncated: boolean }
  | { readonly ok: false; readonly none?: true; readonly failure: PairFailure };

/** GitHub in one trip on the web: on its way (this tab navigates to GitHub), or why not; `connected` when there was nothing to do. */
export type ConnectGithubOutcome = { readonly ok: true } | { readonly ok: false; readonly connected?: true; readonly failure: PairFailure };

/** A cloud team's plan, credits and use (GET BILLING_PATH), or why they couldn't be read. */
export type BillingOutcome = { readonly ok: true; readonly billing: BillingState } | { readonly ok: false; readonly failure: PairFailure };

/** What Billing opens in the browser: Stripe's portal, or its checkout for a plan or credits. */
export type BillingOpen = "portal" | BillingBuy;

/** Stripe's page opened in the browser, or the team's refusal in its words. */
export type BillingOpenOutcome = { readonly ok: true } | { readonly ok: false; readonly failure: PairFailure };

/** The spend cap as the team keeps it now (cents a month, null: none), or why it wasn't set. */
export type BillingCapOutcome = { readonly ok: true; readonly capCents: number | null } | { readonly ok: false; readonly failure: PairFailure };

/** A person's or a bot's spend limit as the team keeps it now, with this month's spend, or why it wasn't set. */
export type BillingLimitOutcome = { readonly ok: true; readonly limit: Omit<SpendLimit, "name"> } | { readonly ok: false; readonly failure: PairFailure };

/** The spend warnings on or off as the team keeps them now, or why they weren't changed. */
export type BillingWarningsOutcome = { readonly ok: true; readonly on: boolean } | { readonly ok: false; readonly failure: PairFailure };

/** A cloud workspace's sign-in (GET ACCOUNTS_SIGNIN_PATH, and a change's answer), or why not. */
export type SigninOutcome = { readonly ok: true; readonly signin: SigninState } | { readonly ok: false; readonly failure: PairFailure };

/** The Agent connector's answer to a request (shared/connector.ts), or the workspace's refusal in its words. */
export type ConnectorOutcome = { readonly ok: true; readonly answer: ConnectorAnswer } | { readonly ok: false; readonly failure: PairFailure };

/** A page of the sign-in settings (an email domain's, the company's sign-in or its test) opened in the browser, or the workspace's refusal in its words. */
export type SigninDomainOutcome = { readonly ok: true } | { readonly ok: false; readonly failure: PairFailure };

/** The account deleted for good (`workspaces`: those deleted with it), and its workspaces gone from this app; or the cloud's refusal in its words (the only owner of a workspace with other members, the email typed isn't the account's). */
/** What deleting the account would take (shared/legal.ts), or why it couldn't be read. */
export type AccountPreviewOutcome = { readonly ok: true; readonly preview: AccountPreview } | { readonly ok: false; readonly failure: PairFailure };

export type DeleteAccountOutcome = { readonly ok: true; readonly workspaces: readonly string[] } | { readonly ok: false; readonly failure: PairFailure };

/** The team deleted for good, and gone from this app; or the team's refusal in its words (not the owner, the name typed isn't its name, agents running). */
export type DeleteTeamOutcome = { readonly ok: true } | { readonly ok: false; readonly failure: PairFailure };

/** A new empty workspace made and connected, the hub it is here; or the cloud's refusal in its words (at the most one person may make, too many new ones from this address). */
export type NewWorkspaceOutcome = { readonly ok: true; readonly hub: HubId } | { readonly ok: false; readonly failure: PairFailure };

/** An invite taken back, or why not. */
export type RevokeInviteOutcome = { readonly ok: true } | { readonly ok: false; readonly failure: PairFailure };
