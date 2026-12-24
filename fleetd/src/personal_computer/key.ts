// Pure-Node Ed25519 key generation, signing, and offline pending-revoke tracking for a person's own computer.
// Runs inside the desktop app's child process (Electron utilityProcess / Node / Bun) with zero Bun-only APIs.
import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** RFC 8410 PKCS#8 DER prefix for a raw 32-byte Ed25519 private seed. */
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** Generates a fresh Ed25519 keypair as raw 32-byte base64 strings (matching `verifyEd25519` in upgrade_proof.ts). */
export function generatePersonalComputerKey(): { privateKeyB64: string; pubKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const privDer = privateKey.export({ format: "der", type: "pkcs8" });
  const pubDer = publicKey.export({ format: "der", type: "spki" });
  return {
    privateKeyB64: privDer.subarray(privDer.length - 32).toString("base64"),
    pubKey: pubDer.subarray(pubDer.length - 32).toString("base64"),
  };
}

/** Signs `message` (UTF-8) with a raw 32-byte base64 Ed25519 private seed, returning a base64 signature. */
export function signPersonalComputerMessage(privateKeyB64: string, message: string): string {
  const seed = Buffer.from(privateKeyB64, "base64");
  if (seed.length !== 32) {
    throw new Error(`invalid Ed25519 private key length: expected 32 bytes, got ${seed.length}`);
  }
  const key = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  return sign(null, Buffer.from(message, "utf8"), key).toString("base64");
}

export const pendingRevokesPath = (dataDir: string): string => join(dataDir, "pending-revokes.json");

/** Reads computer ids turned off offline that still need a hub revoke once back online. */
export function readPendingRevokes(dataDir: string): string[] {
  try {
    const parsed = JSON.parse(readFileSync(pendingRevokesPath(dataDir), "utf8"));
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
  } catch {
    return [];
  }
}

function writePendingRevokes(dataDir: string, ids: string[]): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const path = pendingRevokesPath(dataDir);
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(ids)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/** Records a computer id turned off offline so the app can finish revoking it on the hub when reconnected. */
export function addPendingRevoke(dataDir: string, computerId: string): void {
  const existing = readPendingRevokes(dataDir);
  if (existing.includes(computerId)) return;
  writePendingRevokes(dataDir, [...existing, computerId]);
}

/** Clears a pending offline revoke once the hub has confirmed it. */
export function clearPendingRevoke(dataDir: string, computerId: string): void {
  const existing = readPendingRevokes(dataDir);
  if (!existing.includes(computerId)) return;
  writePendingRevokes(
    dataDir,
    existing.filter((id) => id !== computerId),
  );
}
