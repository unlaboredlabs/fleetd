// The TLS identity instances show one another, made from the one shared key (PEER_KEY) and nothing else: no
// certificate files to hand out or renew. Every instance derives the same root and the same leaf key, and signs
// itself the same certificate; each side then checks the other's against that root. Whoever lacks the key can make
// neither, so the listener takes frames from instances only.
import { createECDH, createPrivateKey, createPublicKey, hkdfSync, type KeyObject, sign } from "node:crypto";

/** The name on the certificate, which a dialing instance asks for whatever the address. */
export const PEER_NAME = "fleetd-peer";
const ROOT_NAME = "fleetd-peer-root";
const PEER_SALT = "fleetd-peer";

type Bytes = Uint8Array | number[];
const length = (n: number): number[] => (n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff]);
// DER: a tag, the length, the parts.
function der(tag: number, ...parts: Bytes[]): Uint8Array {
  const body = Buffer.concat(parts.map((part) => Buffer.from(part as Uint8Array)));
  return Buffer.concat([Buffer.from([tag, ...length(body.length)]), body]);
}
const sequence = (...parts: Bytes[]) => der(0x30, ...parts);
const oid = (hex: string) => der(0x06, Buffer.from(hex, "hex"));
const ECDSA_SHA256 = sequence(oid("2a8648ce3d040302"));
const name = (commonName: string) => sequence(der(0x31, sequence(oid("550403"), der(0x0c, Buffer.from(commonName)))));
const time = (text: string) => der(0x18, Buffer.from(text));
const extension = (id: string, critical: boolean, value: Uint8Array) => sequence(oid(id), critical ? [0x01, 0x01, 0xff] : [], der(0x04, value));

/** A P-256 key that is the same wherever the secret is. */
function keyFrom(secret: string, salt: string, label: string): { key: KeyObject; spki: Uint8Array } {
  const d = Buffer.from(hkdfSync("sha256", secret, salt, label, 32));
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(d);
  const point = ecdh.getPublicKey();
  const b64 = (bytes: Buffer) => bytes.toString("base64url");
  const key = createPrivateKey({ key: { kty: "EC", crv: "P-256", d: b64(d), x: b64(point.subarray(1, 33)), y: b64(point.subarray(33)) }, format: "jwk" });
  return { key, spki: createPublicKey(key).export({ type: "spki", format: "der" }) };
}

// An X.509 v3 certificate: a CA when `ca`, else for the server and client named `subject`.
function certificate(subject: string, spki: Uint8Array, issuerKey: KeyObject, ca: boolean): string {
  const tbs = sequence(
    der(0xa0, [0x02, 0x01, 0x02]),
    der(0x02, [ca ? 1 : 2]),
    ECDSA_SHA256,
    name(ROOT_NAME),
    // No expiry to run into: the key is the secret, and changing PEER_KEY replaces both.
    sequence(time("20260101000000Z"), time("99991231235959Z")),
    name(subject),
    spki,
    der(0xa3, sequence(ca ? extension("551d13", true, sequence([0x01, 0x01, 0xff])) : extension("551d11", false, sequence(der(0x82, Buffer.from(subject)))))),
  );
  const signed = sequence(tbs, ECDSA_SHA256, der(0x03, [0], sign("sha256", tbs, issuerKey)));
  const lines = Buffer.from(signed).toString("base64").match(/.{1,64}/g) as string[];
  return `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`;
}

export type Identity = { ca: string; cert: string; key: string };

/** `salt` goes into the keys beside the secret: the instances of one service must all have the same, or they refuse one another. */
export function identity(secret: string, subject = PEER_NAME, salt = PEER_SALT): Identity {
  const root = keyFrom(secret, salt, "peer tls root");
  const leaf = keyFrom(secret, salt, "peer tls leaf");
  return {
    ca: certificate(ROOT_NAME, root.spki, root.key, true),
    cert: certificate(subject, leaf.spki, root.key, false),
    key: leaf.key.export({ type: "pkcs8", format: "pem" }) as string,
  };
}
