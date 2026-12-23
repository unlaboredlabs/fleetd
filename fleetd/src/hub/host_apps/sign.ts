// Signing as a workspace's own app on GitCafe (ES256: ECDSA on P-256) and Origin (EdDSA: Ed25519), without the hub.
// No error here holds any part of a key: each says only what kind of key was expected.
import { createPrivateKey, type KeyObject, sign } from "node:crypto";

export const b64url = (b: Uint8Array | string): string => Buffer.from(b).toString("base64url");

/** Thrown for a key the host wouldn't take; its message is what the tools say. */
export class KeyError extends Error {}

function privateKey(pem: string): KeyObject {
  try {
    return createPrivateKey({ key: pem, format: "pem" });
  } catch {
    throw new KeyError("that isn't a PEM private key: paste the whole file, from -----BEGIN to -----END");
  }
}

/** The P-256 private key GitCafe's app assertions are signed with. */
export function p256(pem: string): KeyObject {
  const key = privateKey(pem);
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new KeyError("GitCafe takes an ECDSA P-256 private key, and that is another kind of key");
  }
  return key;
}

/** The Ed25519 private key Origin's app JWTs are signed with. */
export function ed25519(pem: string): KeyObject {
  const key = privateKey(pem);
  if (key.asymmetricKeyType !== "ed25519") throw new KeyError("Origin takes an Ed25519 private key, and that is another kind of key");
  return key;
}

/** A compact JWT of `header` and `claims`, signed with `key` as `alg` says. */
export function jwt(alg: "ES256" | "EdDSA", key: KeyObject, header: Record<string, string>, claims: Record<string, unknown>): string {
  const signed = `${b64url(JSON.stringify({ alg, typ: "JWT", ...header }))}.${b64url(JSON.stringify(claims))}`;
  let signature: Buffer;
  try {
    // JWS wants ES256's two numbers side by side (P1363), not the DER OpenSSL makes by default.
    signature = alg === "ES256" ? sign("sha256", Buffer.from(signed), { key, dsaEncoding: "ieee-p1363" }) : sign(null, Buffer.from(signed), key);
  } catch {
    throw new KeyError("the app's private key couldn't sign");
  }
  return `${signed}.${b64url(signature)}`;
}
