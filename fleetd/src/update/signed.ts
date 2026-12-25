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
//
// The check itself is signed_check.ts, which reads no file, so the desktop app's build takes it too.
import bundled from "./release-certs.pem" with { type: "text" };
import { certificates, type SignedKind, verifySignedBy } from "./signed_check.ts";

export { certificates, signedHeader, signedName, type SignedKind } from "./signed_check.ts";

/** Who signs fleetd's releases: what this program takes an update from. */
export const RELEASE_CERTS: readonly string[] = certificates(bundled);

/**
 * The JSON bytes a signed file of `kind` holds, once one of `certs` signed them; else an Error saying in plain words
 * why the file isn't taken.
 */
export const verifySigned = (kind: SignedKind, file: Uint8Array, certs: readonly string[] = RELEASE_CERTS): Uint8Array => verifySignedBy(kind, file, certs);
