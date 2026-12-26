// What the GitHub area keeps sealed (the App's private key and client secret, people's tokens) is sealed under the
// team's own key, which the vault area holds (src/vault/team_keys.ts: `seal` and `open`, the same shape as here).
// The team is the transaction's, and a value sealed for one team doesn't open for another.
import type { Service, Tx } from "../area.ts";

/** Any Call or Run fits. */
export type At = { readonly tx: Tx; readonly service: Service };

export type Sealing = {
  seal(at: At, plain: Uint8Array): Promise<Uint8Array>;
  /** Undefined when it isn't this team's. */
  open(at: At, sealed: Uint8Array): Promise<Uint8Array | undefined>;
};

export const sealText = (sealing: Sealing, at: At, plain: string): Promise<Uint8Array> => sealing.seal(at, new TextEncoder().encode(plain));

export async function openText(sealing: Sealing, at: At, sealed: Uint8Array): Promise<string | undefined> {
  const plain = await sealing.open(at, new Uint8Array(sealed));
  return plain === undefined ? undefined : new TextDecoder().decode(plain);
}
