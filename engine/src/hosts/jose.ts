// Signed tokens a git host hands fleetd (Origin's installation receipt, GitCafe's ID token) and its webhooks' Ed25519
// signatures, checked against the host's own published keys with node's crypto: no library. A key set is read from the
// host at most every 10 minutes per instance, kept 10 more when the host doesn't answer, and read again at once when a
// token names a key fleetd hasn't seen (the hosts rotate theirs).
import { createPublicKey, type KeyObject, verify } from "node:crypto";

export type Jwk = { kid?: string; kty?: string; crv?: string; alg?: string } & Record<string, unknown>;
export type Jwt = { header: Record<string, unknown>; claims: Record<string, unknown> };

const FRESH_MS = 10 * 60_000;
const STALE_MS = 20 * 60_000;
/** An unknown key id makes fleetd read the keys again, but not more often than this. */
const AGAIN_MS = 30_000;
const TIMEOUT_MS = 10_000;

const part = (text: string): Record<string, unknown> | undefined => {
  try {
    const v: unknown = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};

export function keyOf(jwk: Jwk): KeyObject | undefined {
  try {
    return createPublicKey({ key: jwk as never, format: "jwk" });
  } catch {
    return undefined;
  }
}

/** Whether `signature` is `key`'s over `data` with `alg`; an algorithm not listed here is never one. */
export function verified(alg: string, key: KeyObject, data: Uint8Array, signature: Uint8Array): boolean {
  try {
    if (alg === "EdDSA") return key.asymmetricKeyType === "ed25519" && verify(null, data, key, signature);
    if (alg === "ES256" || alg === "ES384") {
      const curve = alg === "ES256" ? "prime256v1" : "secp384r1";
      return key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === curve && verify(alg === "ES256" ? "sha256" : "sha384", data, { key, dsaEncoding: "ieee-p1363" }, signature);
    }
    if (alg === "RS256") return key.asymmetricKeyType === "rsa" && verify("sha256", data, key, signature);
    return false;
  } catch {
    return false;
  }
}

/**
 * The token's header and claims when one of `keys` signed it with one of `algs`: the key the header names by `kid`,
 * never another. Undefined for anything else: no signature, `none`, an algorithm not asked for, a key not there.
 */
export function verifyJwt(token: string, keys: readonly Jwk[], algs: readonly string[]): Jwt | undefined {
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((p) => p === "")) return undefined;
  const header = part(parts[0]!);
  const claims = part(parts[1]!);
  if (!header || !claims || typeof header.alg !== "string" || !algs.includes(header.alg) || typeof header.kid !== "string") return undefined;
  const jwk = keys.find((k) => k.kid === header.kid);
  const key = jwk && keyOf(jwk);
  if (!key) return undefined;
  return verified(header.alg, key, Buffer.from(`${parts[0]}.${parts[1]}`), Buffer.from(parts[2]!, "base64url")) ? { header, claims } : undefined;
}

/** The key id a token names, read before anything is trusted: only to know whether the keys in hand could hold it. */
export const kidOf = (token: string): string | undefined => {
  const kid = part(token.split(".")[0] ?? "")?.kid;
  return typeof kid === "string" ? kid : undefined;
};

type Held = { keys: Jwk[]; readMs: number; triedMs: number };

/** One instance's copy of each host's keys, by address. */
export class KeySets {
  readonly #held = new Map<string, Held>();
  constructor(private readonly now: () => number) {}

  async #read(url: string): Promise<Jwk[] | undefined> {
    try {
      const answer = await fetch(url, { headers: { accept: "application/json", "user-agent": "fleetd" }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (answer.status !== 200) return undefined;
      const body = (await answer.json()) as { keys?: unknown };
      return Array.isArray(body.keys) ? body.keys.filter((k): k is Jwk => k !== null && typeof k === "object") : undefined;
    } catch {
      return undefined;
    }
  }

  /** The host's keys; read again when `kid` isn't among those in hand. Empty when the host never answered. */
  async keys(url: string, kid?: string): Promise<Jwk[]> {
    const now = this.now();
    const held = this.#held.get(url);
    const lacks = kid !== undefined && held !== undefined && !held.keys.some((k) => k.kid === kid);
    if (held && now - held.readMs < FRESH_MS && !(lacks && now - held.triedMs >= AGAIN_MS)) return held.keys;
    const read = await this.#read(url);
    if (read) {
      this.#held.set(url, { keys: read, readMs: now, triedMs: now });
      return read;
    }
    if (held) held.triedMs = now;
    return held && now - held.readMs < STALE_MS ? held.keys : [];
  }

  /**
   * The host's keys read anew, for a signature none of those in hand made and that names no key (the host may have
   * changed its keys): undefined when they were read or tried a moment ago, or the host didn't answer.
   */
  async again(url: string): Promise<Jwk[] | undefined> {
    const now = this.now();
    const held = this.#held.get(url);
    if (held && now - held.triedMs < AGAIN_MS) return undefined;
    const read = await this.#read(url);
    if (read) this.#held.set(url, { keys: read, readMs: now, triedMs: now });
    else if (held) held.triedMs = now;
    return read;
  }
}
