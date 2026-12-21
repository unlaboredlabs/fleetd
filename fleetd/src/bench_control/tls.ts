import { createPrivateKey, X509Certificate } from "node:crypto";
import { BlockList, isIPv4 } from "node:net";
import { check, sha256 } from "../bench_git/contract.ts";

export type Leaf = { cert: string; key: string };
export type PrivateTLS = Leaf & { address: string; ca: string; caSha256: string; clientSha256: string };

const privateLinks = new BlockList();
privateLinks.addSubnet("10.0.0.0", 8);
privateLinks.addSubnet("172.16.0.0", 12);
privateLinks.addSubnet("192.168.0.0", 16);

export function privateLink(address: string, port: 8443 | 8444): { host: string; port: number } {
  check(isIPv4(address) && privateLinks.check(address));
  return { host: address, port };
}

export function rootCertificate({ ca, caSha256 }: PrivateTLS) {
  const root = new X509Certificate(ca);
  check(root.ca && sha256(root.raw) === caSha256);
  return root;
}

export function checkLeaf(leaf: X509Certificate, root: X509Certificate, deadlineMs: number, name?: string) {
  const expires = Date.parse(leaf.validTo);
  check(!leaf.ca && leaf.verify(root.publicKey) && Date.parse(leaf.validFrom) <= Date.now() &&
    Date.now() < expires && expires <= deadlineMs &&
    (!name || leaf.checkHost(name, { subject: "never", wildcards: false }) === name));
  return expires;
}

export function localLeaf({ cert, key }: Leaf, root: X509Certificate, deadlineMs: number, name?: string) {
  const leaf = new X509Certificate(cert);
  check(leaf.checkPrivateKey(createPrivateKey(key)));
  const expires = checkLeaf(leaf, root, deadlineMs, name);
  return { leaf, expires };
}
