// The web app's bundle (`pnpm build:web`, out/web) published per merge, as the desktop's renderer hot update is
// (renderer-bundle.ts), so fleetd cloud serves a page-only change within minutes of its merge instead of at its next
// deploy of a newer pin. Node's own modules only: the release's signing job runs this with no npm install, so its key
// is never near npm's packages (scripts/web-bundle.ts, .github/workflows/web-bundle.yml).
//
// The feed is edge's `web-<contract>.json`, one per contract: { payload, signature }, `payload` the JSON text of a
// WebPayload and `signature` its signature, with WEB_SIGNING_PREFIX in front, by the phone's over-the-air update key
// (the renderer's and the phone's own prefixes keep any of those from passing here). The cloud reads the one of its
// own contract, so a page goes out only to a cloud whose hub speaks what the page speaks.
//
// The contract (webContractOf) is what the page relies on of the hub and the cloud: the hub's wire contract
// (src/shared/contracts: its types and the JSON Schemas the hub decodes calls with) and the browser's shell (src/web:
// the cloud's /web/ calls, the sign-in, the service worker), byte for byte. A commit that changes either is a new
// contract, which the cloud takes only once its pin holds that commit; any other commit (a screen, a panel, a style)
// keeps the contract of the one before, and reaches the cloud at once.
import { createHash, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { filesUnder, sha256 } from "./renderer-bundle.ts";

export { pack, unpack } from "./renderer-bundle.ts";

export const WEB_SIGNING_PREFIX = "fleetd web bundle v1\n";

/** The folders under app/desktop whose files are the web contract. */
export const WEB_CONTRACT_DIRS = ["src/shared/contracts", "src/web"] as const;
/** Files of those folders that aren't the page's: tests and their snapshots. */
const NOT_CONTRACT = /(?:\.test\.[cm]?[jt]sx?|\.snap)$|(?:^|\/)__snapshots__\//u;

export interface WebPayload {
  /** The fleetd commit the page was built from (40 hex). */
  readonly commit: string;
  /** That commit's committer time, seconds since the epoch: newer builds have later times (main is one line). */
  readonly at: number;
  /** webContractOf the tree it was built from. */
  readonly contract: string;
  /** The archive's asset name beside the manifest. */
  readonly file: string;
  readonly sha256: string;
  readonly size: number;
  /** Every file of out/web, by its path there, with its SHA-256; `.br` beside each script and style it compresses. */
  readonly files: Readonly<Record<string, string>>;
}

export interface WebManifest {
  readonly payload: string;
  readonly signature: string;
}

const HEX40 = /^[0-9a-f]{40}$/u;
const HEX64 = /^[0-9a-f]{64}$/u;
const PATH = /^(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)*$/u;
const ASSET = /^web-[0-9a-f]{7,40}-[0-9a-f]{16}\.bin$/u;
const MAX_FILES = 5000;
const MAX_BYTES = 200 * 1024 * 1024;

/** The manifest's asset name for `contract`: what the cloud of that contract reads. */
export const manifestName = (contract: string): string => `web-${contract}.json`;

/** The build stamp index.html carries (`<meta name="fleetd-build">`): `<at>.<commit>`, which the page compares. */
export const buildStamp = (payload: Pick<WebPayload, "at" | "commit">): string => `${String(payload.at)}.${payload.commit}`;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A payload's fields checked one by one; null for anything else. */
export const parseWebPayload = (text: string): WebPayload | null => {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  const { commit, at, contract, file, sha256: sum, size, files } = raw;
  if (typeof commit !== "string" || !HEX40.test(commit)) return null;
  if (typeof at !== "number" || !Number.isInteger(at) || at <= 0) return null;
  if (typeof contract !== "string" || !HEX64.test(contract)) return null;
  if (typeof file !== "string" || !ASSET.test(file)) return null;
  if (typeof sum !== "string" || !HEX64.test(sum)) return null;
  if (typeof size !== "number" || !Number.isInteger(size) || size <= 0 || size > MAX_BYTES) return null;
  if (!isRecord(files)) return null;
  const entries = Object.entries(files);
  if (entries.length === 0 || entries.length > MAX_FILES || !("index.html" in files)) return null;
  for (const [path, hash] of entries) if (!PATH.test(path) || typeof hash !== "string" || !HEX64.test(hash)) return null;
  return { commit, at, contract, file, sha256: sum, size, files: files as Record<string, string> };
};

/** RSA and EC keys sign a SHA-256 digest; Ed25519 takes no digest. */
const algorithm = (key: KeyObject): string | null => (key.asymmetricKeyType === "ed25519" ? null : "sha256");
const signed = (payload: string): Buffer => Buffer.from(WEB_SIGNING_PREFIX + payload, "utf8");

/** The payload a manifest carries, once its signature checks out with `certificate` (a PEM certificate or public key). */
export const verifyWebManifest = (body: unknown, certificate: string): WebPayload | null => {
  if (!isRecord(body) || typeof body["payload"] !== "string" || typeof body["signature"] !== "string") return null;
  const { payload, signature } = body as unknown as WebManifest;
  try {
    const key = createPublicKey(certificate);
    if (!verify(algorithm(key), signed(payload), key, Buffer.from(signature, "base64"))) return null;
  } catch {
    return null;
  }
  return parseWebPayload(payload);
};

/** The manifest for `payload`, signed with `privateKey` (PEM). For the signing job and tests. */
export const signWebManifest = (payload: WebPayload, privateKey: string): WebManifest => {
  const text = JSON.stringify(payload);
  const key = createPublicKey(privateKey);
  return { payload: text, signature: sign(algorithm(key), signed(text), privateKey).toString("base64") };
};

/**
 * The web contract of the app/desktop tree at `desktop`: the SHA-256 over WEB_CONTRACT_DIRS' files (tests aside), each
 * its path from `desktop`, its length and its bytes, in path order. fleetd cloud reckons its own from its pinned tree
 * with this same function, so the two agree exactly when those files do.
 */
export const webContractOf = (desktop: string): string => {
  const hash = createHash("sha256");
  const paths = WEB_CONTRACT_DIRS.flatMap((dir) => filesUnder(join(desktop, dir)).map((p) => `${dir}/${p}`))
    .filter((p) => !NOT_CONTRACT.test(p))
    .sort();
  for (const path of paths) {
    const data = readFileSync(join(desktop, path));
    hash.update(`${path}\0${String(data.length)}\0`).update(data);
  }
  return hash.digest("hex");
};

export { sha256 };
