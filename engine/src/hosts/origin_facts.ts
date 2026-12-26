// What this service knows of Origin beyond fleetd's own kit (fleetd/hub/host_apps/origin): the signed receipt an install
// comes back with, and how its webhook is signed and what an event names. It follows Origin's documentation
// (docs.grok.com/build/agents-window/api/origin.md).
import { createHash } from "node:crypto";
import type { Endpoints } from "fleetd/hub/host_apps/rules";
import { type Jwk, type Jwt, keyOf, verified } from "./jose.ts";

/** Where Origin publishes the keys it signs receipts and webhooks with. */
export const KEYS_PATH = "/v1/origin/keys";
/** The issuer a receipt names. */
export const issuerOf = (ep: Endpoints): string => ep.api + "/v1/origin";

export const RECEIPT = { typ: "origin-installation-receipt+jwt", algs: ["EdDSA"] } as const;

export type Receipt = { installationId: string; jti: string; state: string; expS: number; installedBy?: string };

const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const row = (v: unknown): Record<string, unknown> => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/**
 * What a verified receipt says, when it is one of Origin's for this app that hasn't ended: the installation is its
 * `sub`, never the address's. Undefined otherwise.
 */
export function receiptOf(token: Jwt, want: { issuer: string; appId: string; nowS: number }): Receipt | undefined {
  const c = token.claims;
  if (token.header.typ !== RECEIPT.typ || c.iss !== want.issuer || c.aud !== want.appId) return undefined;
  if (typeof c.exp !== "number" || c.exp <= want.nowS) return undefined;
  const installationId = text(c.sub);
  const jti = text(c.jti);
  const state = text(c.state);
  if (installationId === undefined || jti === undefined || state === undefined) return undefined;
  const by = text(row(c.installedBy).id);
  return { installationId, jti, state, expS: c.exp, ...(by === undefined ? {} : { installedBy: by }) };
}

/** The webhook's headers, lower-cased as a Request gives them. */
export const HEADERS = { id: "webhook-id", timestamp: "webhook-timestamp", signature: "webhook-signature", app: "webhook-app-id", installation: "webhook-installation-id" } as const;

/**
 * Whether one of Origin's keys signed this delivery: each `v1ed,<base64>` in the header is an Ed25519 signature over
 * the lower-case hex SHA-256 of `<id>.<timestamp>.<raw body>`.
 */
export function signed(keys: readonly Jwk[], id: string, timestamp: string, raw: Uint8Array, header: string | null): boolean {
  if (header === null) return false;
  const digest = Buffer.from(createHash("sha256").update(`${id}.${timestamp}.`).update(raw).digest("hex"), "utf8");
  const signatures = header
    .split(/\s+/)
    .filter((s) => s.startsWith("v1ed,"))
    .map((s) => Buffer.from(s.slice("v1ed,".length), "base64"));
  for (const jwk of keys) {
    const key = keyOf(jwk);
    if (key && signatures.some((s) => verified("EdDSA", key, digest, s))) return true;
  }
  return false;
}

/** What fleetd reads of a delivery's body, which is what counts once it is verified: whose it is and what kind. */
export type OriginEvent = { appId?: string; installationId?: string; type: string; atMs?: number };

export function eventOf(body: unknown): OriginEvent | undefined {
  const b = row(body);
  const event = row(b.event);
  const type = text(event.type);
  if (type === undefined) return undefined;
  const out: OriginEvent = { type };
  const app = text(b.appId);
  if (app !== undefined) out.appId = app;
  const installation = text(b.installationId);
  if (installation !== undefined) out.installationId = installation;
  const at = typeof event.eventTime === "string" ? Date.parse(event.eventTime) : Number.NaN;
  if (Number.isFinite(at)) out.atMs = at;
  return out;
}

export const isInstallation = (type: string): boolean => type.startsWith("installation.");

/** All a token for git's read alone holds (a diff on the train's machine): the contents, never a push. In fleetd's spelling, as its login's scopes. */
export const GIT_READ: readonly string[] = ["r:contents:read"];
