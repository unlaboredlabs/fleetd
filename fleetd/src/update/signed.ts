// A release's signed files (.github/release/sign.sh): `release.signed` holds release.json and, on the edge release,
// `rollout.signed` holds rollout.json, each signed with fleetd's updates key, which also signs the desktop app's page
// updates, the web bundle and the phone's updates, under a first line of its own so no signature of one kind passes
// for another.
//
//   fleetd release v1
//   <the signature, base64, on one line>
//   <release.json, byte for byte, to the end of the file>
//
// The signature (RSA with SHA-256, PKCS #1 v1.5: what `openssl dgst -sha256 -sign` makes) is over the first line, its
// newline, and the JSON's bytes. One file and not a signature beside the JSON: GitHub's downloads can serve files of
// two builds to one reader (index.ts).
//
// Who may sign is release-certs.pem, built into the program: one or more certificates or public keys, PEM, one after
// the other. A file signed by any of them is taken, so a new key is listed one build before it starts to sign and the
// old one leaves once no build that lists only it still updates. Only a certificate's key is read: its dates are not,
// so it never expires under a machine that has been off for years. site/install.sh holds the same list and checks
// the same file with openssl.
import { createPublicKey, verify, type KeyObject } from "node:crypto";
import bundled from "./release-certs.pem" with { type: "text" };

export type SignedKind = "release" | "rollout";

/** A kind's first line, without its newline. */
export const signedHeader = (kind: SignedKind): string => `fleetd ${kind} v1`;

/** The file a kind's JSON is signed into, beside it in the release. */
export const signedName = (kind: SignedKind): string => `${kind}.signed`;

/** The certificates and public keys of a PEM list, each as its own PEM. */
export function certificates(pem: string): string[] {
  return pem.match(/-----BEGIN (CERTIFICATE|PUBLIC KEY)-----[\s\S]*?-----END \1-----/g) ?? [];
}

/** Who signs fleetd's releases: what this program takes an update from. */
export const RELEASE_CERTS: readonly string[] = certificates(bundled);

const NEWLINE = 0x0a;

/**
 * The JSON bytes a signed file of `kind` holds, once one of `certs` signed them; else an Error saying in plain words
 * why the file isn't taken.
 */
export function verifySigned(kind: SignedKind, file: Uint8Array, certs: readonly string[] = RELEASE_CERTS): Uint8Array {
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
