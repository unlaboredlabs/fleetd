// What sign-in, the vault, Google and code hosts ask of the host service: plugs as in ../plugs.ts, by its rules.
import type { Composio } from "fleetd/hub/google/composio";
import type { Asked, Route, Service, Tx } from "../area.ts";
import { plug, type Sql } from "../plugs.ts";

// ── People: who is signed in in this browser ─────────────────────────────────────────────────────────────────────

/** A route's `session` (`Route`): the workspace in the path and the key the browser holds there. A sign-in it can't show is refused. */
export const webSession = plug<Parameters<NonNullable<Route["session"]>>, ReturnType<NonNullable<Route["session"]>>>(() =>
  Response.json({ code: "signed_out", message: "You're signed out.", fix: "Sign in again." }, { status: 401, headers: { "cache-control": "no-store" } }),
);

/**
 * Whose browser it is, for a page that takes the person `personId` on to another service's sign-in or back from it: the
 * email it is signed in with here, and whether that is theirs. Else the answer to give: its way to a sign-in and back to
 * `path`, or a refusal.
 */
export const signedIn = plug(async (_asked: Asked, _service: Service, _team: string, _personId: string, _path: string): Promise<{ email: string; theirs: boolean } | Response> =>
  new Response("This browser can't show who is signed in here, so nothing was done.", { status: 403, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } }),
);

// ── Google connections: the account at Composio they run on ──────────────────────────────────────────────────────

/** Composio, with the key the connections run on; throws when there is none. */
export const composio = plug((_service: Service): Composio => {
  throw new Error("Google connections aren't set up here");
});

/** Whether the workspace may connect Google and use it, asked on `sql` when given. */
export const googleOpen = plug(async (_service: Service, _team: string, _sql?: Tx | Service["db"]["sql"]): Promise<boolean> => false);

/** Counts one call the workspace is about to make: how many are left after it, or undefined, and then it isn't made, when none was left beside the `keep` it leaves for others. */
export const countGoogleCall = plug(async (_service: Service, _team: string, _keep?: number): Promise<number | undefined> => undefined);

/** Counts one new mail the workspace was told of, in the transaction that notes it. */
export const countGoogleMail = plug(async (_tx: Tx, _service: Service, _team: string): Promise<void> => {});

/** Ends an account at Composio that no row names: its access at Google revoked where no other connection has the same, then deleted. */
export const eraseGoogleAccount = plug(async (_service: Service, _accountId: string): Promise<unknown> => undefined);

/** Keeps which Google account the sign-in to the account `accountId` at Composio chose: `googleId`, Google's own id for it. */
export const googleChosen = plug(async (_tx: Tx, _accountId: string, _googleId: string): Promise<void> => {});

/** The workspace's connection, if any, already on the Google account that sign-in chose, held until the transaction ends. */
export const googleAlreadyAt = plug(async (_tx: Tx, _accountId: string): Promise<string | undefined> => undefined);

// ── fleetd's computers: sign-ins and secrets on them ─────────────────────────────────────────────────────────────

/** SQL, true while the session that `id` (a column) names is on one and not stopped. Never, where there are none: what a machine or the service claims is told by its own name, not here. */
export const computerUp = plug((tx: Tx, _id: Sql): Sql => tx`false`);

/** SQL, the prompts of sessions there for a tool whose name starts with `prefix`, waiting or behind one that does: a row each, `<session>/<request>`. */
export const promptsOnComputers = plug((tx: Tx, _prefix: string): Sql => tx`select null::text where false`);

/** The key a secret for them is sealed to; undefined when the team has none. */
export const computersKey = plug(async (_tx: Tx): Promise<string | undefined> => undefined);

// ── Ops: what the operator of many teams limits and keeps beside them ────────────────────────────────────────────

/** Throws the limit's refusal when the team keeps as many of `what` as it may. In the team's transaction. */
export const countRoom = plug(async (_tx: Tx, _what: "mcp_servers"): Promise<void> => {});

/** What a team ended has to go at another service too: that work runs at the next beat, not at its next look. */
export const wakeErasures = plug((_service: Service): void => {});

/** Wraps again, in a master key rotation, what is sealed under the master key beside the teams' own keys. */
export const rewrapOthers = plug(async (_service: Service): Promise<void> => {});
