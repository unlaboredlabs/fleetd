// What this service knows of GitCafe beyond fleetd's own kit (fleetd/hub/host_apps/gitcafe): how its webhook is signed
// and what an event names, its sign-in (OpenID Connect, a public client with PKCE), and its one refusal of an app. It
// follows GitCafe's documentation (git.cafe/docs/integrations/webhooks.md,
// git.cafe/docs/integrations/sign-in-with-gitcafe.md).
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Endpoints } from "fleetd/hub/host_apps/rules";
import type { Jwt } from "./jose.ts";

/** The webhook's headers, lower-cased as a Request gives them. */
export const HEADERS = { event: "x-gitcafe-event", delivery: "x-gitcafe-delivery", timestamp: "x-gitcafe-timestamp", signature: "x-gitcafe-signature" } as const;

/** Whether GitCafe signed `raw` at `timestamp` with the app's webhook secret: `sha256=` and the hex HMAC of `<timestamp>.<raw body>`. */
export function signed(secret: string, timestamp: string, raw: Uint8Array, signature: string | null): boolean {
  if (signature === null || !signature.startsWith("sha256=")) return false;
  const want = createHmac("sha256", secret).update(`${timestamp}.`).update(raw).digest();
  const got = Buffer.from(signature.slice("sha256=".length), "hex");
  return got.length === want.length && timingSafeEqual(got, want);
}

/** What fleetd reads of an event: never what happened to a pull request, only whose it is and when it was. */
export type CafeEvent = {
  /** The event's own id: the same however often GitCafe sends it again. */
  id: string;
  type: string;
  /** When it happened, by GitCafe (`createdAt`): a resend of an old event still says the old time. */
  atMs?: number;
  installationId?: string;
  /** The account that did it, by its stable id: the one a sign-in gives as `sub`. */
  actor?: string;
};

const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : typeof v === "number" && Number.isSafeInteger(v) ? String(v) : undefined);
const row = (v: unknown): Record<string, unknown> => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export function eventOf(body: unknown): CafeEvent | undefined {
  const b = row(body);
  const id = text(b.id);
  const type = text(b.type);
  if (id === undefined || type === undefined) return undefined;
  const out: CafeEvent = { id, type };
  const at = typeof b.createdAt === "string" ? Date.parse(b.createdAt) : Number.NaN;
  if (Number.isFinite(at)) out.atMs = at;
  const installation = text(row(b.installation).id);
  if (installation !== undefined) out.installationId = installation;
  const actor = text(row(b.actor).id);
  if (actor !== undefined) out.actor = actor;
  return out;
}

/** The events that say an installation was made and that it was uninstalled, once for each; and the ones after which fleetd reads it again. */
export const CREATED = "installation.created";
export const UNINSTALLED = "installation.uninstalled";
export const isInstallation = (type: string): boolean => type.startsWith("installation.");

/**
 * Whether an answer is the one GitCafe gives to every call signed with an app's key that it doesn't take: for an
 * installation uninstalled, one of another app, a permission not given, and a key revoked or never known, all alike.
 * Another 403 (a proxy's page) says nothing of the app.
 */
export const shut = (status: number, body: unknown): boolean => status === 403 && row(body).type === "https://cafe.sh/errors/forbidden";

// --- sign-in ---

export const SIGN_IN = {
  authorize: "/api/oauth/authorize",
  token: "/api/oauth/token",
  keys: "/api/oauth/jwks",
  /** Only who the person is: no repository access is asked for here. */
  scope: "openid",
  algs: ["ES256", "ES384", "EdDSA", "RS256"],
} as const;

/** The issuer GitCafe's ID tokens name: its own address. */
export const issuerOf = (ep: Endpoints): string => ep.web;

export const challengeOf = (verifier: string): string => createHash("sha256").update(verifier).digest("base64url");

export function authorizeUrl(ep: Endpoints, ask: { clientId: string; redirect: string; state: string; verifier: string; nonce: string }): string {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: ask.clientId,
    redirect_uri: ask.redirect,
    scope: SIGN_IN.scope,
    state: ask.state,
    nonce: ask.nonce,
    code_challenge: challengeOf(ask.verifier),
    code_challenge_method: "S256",
  });
  return `${ep.web}${SIGN_IN.authorize}?${q}`;
}

/** The form that trades a sign-in's code for its ID token: a public client, so the PKCE verifier and no secret. */
export const tokenForm = (ask: { clientId: string; redirect: string; code: string; verifier: string }): URLSearchParams =>
  new URLSearchParams({ grant_type: "authorization_code", client_id: ask.clientId, redirect_uri: ask.redirect, code: ask.code, code_verifier: ask.verifier });

/**
 * Who signed in, from a verified ID token: its `sub`, when GitCafe issued it for this client, for this round's nonce,
 * and it hasn't ended. Undefined otherwise.
 */
export function subjectOf(token: Jwt, want: { issuer: string; clientId: string; nonce: string; nowS: number }): string | undefined {
  const c = token.claims;
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  if (c.iss !== want.issuer || aud.length !== 1 || aud[0] !== want.clientId || c.nonce !== want.nonce) return undefined;
  if (typeof c.exp !== "number" || c.exp <= want.nowS) return undefined;
  return text(c.sub);
}

/** All a token for git's read alone holds (a diff on the train's machine): the contents, never a push. */
export const GIT_READ: readonly string[] = ["repo:contents:read"];
