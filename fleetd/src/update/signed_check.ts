// The check of a release's signed file (signed.ts says what one is and who may sign), with the list of who signs
// handed in: fleetd's programs give the one built into them (signed.ts), and so does the desktop app
// (app/desktop/src/main/update-signed.ts).
import { createPublicKey, verify, type KeyObject } from "node:crypto";

export type SignedKind = "release" | "rollout";

/** A kind's first line, without its newline. */
export const signedHeader = (kind: SignedKind): string => `fleetd ${kind} v1`;

/** The file a kind's JSON is signed into, beside it in the release. */
export const signedName = (kind: SignedKind): string => `${kind}.signed`;

/** The certificates and public keys of a PEM list, each as its own PEM. */
export function certificates(pem: string): string[] {
  return pem.match(/-----BEGIN (CERTIFICATE|PUBLIC KEY)-----[\s\S]*?-----END \1-----/g) ?? [];
}

const NEWLINE = 0x0a;

/**
 * The JSON bytes a signed file of `kind` holds, once one of `certs` signed them; else an Error saying in plain words
 * why the file isn't taken.
 */
export function verifySignedBy(kind: SignedKind, file: Uint8Array, certs: readonly string[]): Uint8Array {
  const name = signedName(kind);
  const first = file.indexOf(NEWLINE);
  const second = first < 0 ? -1 : file.indexOf(NEWLINE, first + 1);
  if (second < 0 || Buffer.from(file.subarray(0, first)).toString("utf8") !== signedHeader(kind)) {
    throw new Error(`${name} isn't a signed ${kind} file (its first line isn't \`${signedHeader(kind)}\`)`);
  }
  const line = Buffer.from(file.subarray(first + 1, second)).toString("latin1");
  // Node's base64 decoder skips what isn't base64: a signature line must be all of it.
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(line)) throw new Error(`${name}'s signature line isn't base64`);
  const signature = Buffer.from(line, "base64");
  const signed = Buffer.concat([file.subarray(0, first + 1), file.subarray(second + 1)]);
  for (const cert of certs) {
    let key: KeyObject;
    try {
      key = createPublicKey(cert);
    } catch {
      continue;
    }
    try {
      if (verify("sha256", signed, key, signature)) return file.subarray(second + 1);
    } catch {}
  }
  throw new Error(`${name} isn't signed by fleetd's release key`);
}
