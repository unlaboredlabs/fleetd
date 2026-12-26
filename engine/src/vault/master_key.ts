// The master key: the one key the service is given and never makes (MASTER_KEY_FILE, ./README.md). It wraps each team's
// own keys (./team_keys.ts) and fleetd's own few secrets of no team (./team_keys.ts `sealOwn`), and nothing else. Its
// bytes stay inside this class: nothing reads them out, and printing or serialising a config shows the key's id only.
import { createHmac } from "node:crypto";
import { gcmOpen, gcmSeal } from "fleetd/hub/vault/crypto";

/**
 * What a service's keys and kept secrets are bound with before their own names (./team_keys.ts), and its master key's
 * id made with: the one a self-hosted service has. A service that began with another is given its own at its start
 * (`Fleet.sealedAs` of src/config.ts) and keeps it for good: under another, nothing it kept opens again.
 */
export const SEALED_AS = "fleetd";

export class MasterKey {
  readonly #key: Uint8Array;
  readonly #sealedAs: string;
  /** Names the key without telling anything of it: what a wrapped key records, so a rotation knows what is left. */
  readonly id: string;

  constructor(key: Uint8Array, sealedAs = SEALED_AS) {
    if (key.length !== 32) throw new Error("a master key is 32 bytes");
    this.#key = new Uint8Array(key);
    this.#sealedAs = sealedAs;
    this.id = createHmac("sha256", this.#key).update(`${sealedAs}/master-key-id/1`).digest("hex").slice(0, 16);
  }

  /** What it was given to bind with (`SEALED_AS` unless told): no part of the key, and not shown when it is printed. */
  get sealedAs(): string {
    return this.#sealedAs;
  }

  /** The key a file holds: 32 bytes in standard base64, as `openssl rand -base64 32` writes them; undefined for anything else. */
  static parse(text: string, sealedAs?: string): MasterKey | undefined {
    const trimmed = text.trim();
    return /^[A-Za-z0-9+/]{43}=$/.test(trimmed) ? new MasterKey(Buffer.from(trimmed, "base64"), sealedAs) : undefined;
  }

  wrap(key: Uint8Array, aad: Uint8Array): Uint8Array {
    return gcmSeal(this.#key, key, aad);
  }

  /** null when this isn't the key that wrapped it, or `aad` or any byte differs. */
  unwrap(wrapped: Uint8Array, aad: Uint8Array): Uint8Array | null {
    return gcmOpen(this.#key, wrapped, aad);
  }
}
