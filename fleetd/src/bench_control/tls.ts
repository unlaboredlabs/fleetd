import { createPrivateKey, X509Certificate } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";
import { check, sha256 } from "../bench_git/contract.ts";
import { Refusal } from "./refusal.ts";

export type Leaf = { cert: string; key: string };
export type PrivateTLS = Leaf & { address: string; ca: string; caSha256: string; clientSha256: string };

export function privateLink(address: string, port: 8443 | 8444): { host: string; port: number } {
  const suffix = `:${port}`;
  check(typeof address === "string" && address.endsWith(suffix));
  const host = address.slice(0, -suffix.length);
  if (host.startsWith("[") && host.endsWith("]")) {
    const literal = host.slice(1, -1);
    check(isIPv6(literal) && !literal.includes("%"));
    return { host: literal, port };
  }
  check(isIPv4(host) || host.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(host));
  return { host, port };
}

export function rootCertificate({ ca, caSha256 }: PrivateTLS) {
  try {
    const root = new X509Certificate(ca);
    check(root.ca && sha256(root.raw) === caSha256);
    return root;
  } catch { throw new Refusal("certificate"); }
}

export function checkLeaf(leaf: X509Certificate, root: X509Certificate, deadlineMs: number, name?: string) {
  const expires = Date.parse(leaf.validTo);
  check(!leaf.ca && leaf.verify(root.publicKey) && Date.parse(leaf.validFrom) <= Date.now() &&
    Date.now() < expires && expires <= deadlineMs &&
    (!name || leaf.checkHost(name, { subject: "never", wildcards: false }) === name));
  return expires;
}

export function localLeaf({ cert, key }: Leaf, root: X509Certificate, deadlineMs: number, name?: string) {
  try {
    const leaf = new X509Certificate(cert);
    check(leaf.checkPrivateKey(createPrivateKey(key)));
    const expires = checkLeaf(leaf, root, deadlineMs, name);
    return { leaf, expires };
  } catch { throw new Refusal("certificate"); }
}
