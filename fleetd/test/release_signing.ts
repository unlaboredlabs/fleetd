// A key made for the tests, and files signed with it as .github/release/sign.sh signs them (src/update/signed.ts says
// how they read). fleetd's own updates key is never here: a test names its key's certificate list where the release
// scripts look (RELEASE_CERTS), and hands it to the programs' checks as their `certs`.
import { generateKeyPairSync, sign } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { signedHeader, type SignedKind } from "../src/update/signed.ts";

/** A new RSA key: `key` signs (PKCS #8, PEM), `cert` is its public half as a trust list names it (PEM). */
export function testKey(): { key: string; cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { key: privateKey.export({ type: "pkcs8", format: "pem" }) as string, cert: publicKey.export({ type: "spki", format: "pem" }) as string };
}

/** `payload` as a signed file of `kind`, signed with the private key `key`: the bytes sign.sh writes. */
export function signFile(kind: SignedKind, payload: Uint8Array | string, key: string): Uint8Array {
  const header = Buffer.from(`${signedHeader(kind)}\n`, "utf8");
  const body = Buffer.from(payload);
  const signature = sign("sha256", Buffer.concat([header, body]), key).toString("base64");
  return new Uint8Array(Buffer.concat([header, Buffer.from(`${signature}\n`, "utf8"), body]));
}

/** What the release scripts need in their environment to sign with `key`: the key, and `dir`/certs.pem listing `certs`. */
export function signerEnv(dir: string, key: string, certs: string[]): { UPDATES_PRIVATE_KEY_PEM: string; RELEASE_CERTS: string } {
  const list = join(dir, "certs.pem");
  writeFileSync(list, certs.join(""));
  return { UPDATES_PRIVATE_KEY_PEM: key, RELEASE_CERTS: list };
}
