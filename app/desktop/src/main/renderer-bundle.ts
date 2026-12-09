// A renderer bundle: the built page (out/renderer) published alone, so a running app takes a page-only change without a
// full update (renderer-hot.ts). Node's own modules only: the release's signing job runs this with no npm install, so
// its key is never near npm's packages (scripts/renderer-bundle.ts).
//
// The feed's renderer.json is { payload, signature }: `payload` is the JSON text of a Payload, and `signature` its
// signature, with SIGNING_PREFIX in front, by the phone's over-the-air update key (.github/release/mobile-update.sh).
// The app holds that key's certificate from its build. The prefix keeps a signature made for the phone from ever
// passing here. The payload names the archive (`file`, its SHA-256 and size) and every file in it with its SHA-256,
// and main checks a file against that list each time it serves it, so a file changed on disk is never served.
import { createHash, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

export const SIGNING_PREFIX = "fleetd desktop renderer bundle v1\n";
const MAGIC = Buffer.from("FLRB1\n");

export interface Payload {
  /** The build the page was built in (release.version-scheme): applies only over an older one. */
  readonly version: string;
  /** contractOf the main and preload built beside it: the page applies only over the same. */
  readonly contract: string;
  /** The archive's asset name beside renderer.json. */
  readonly file: string;
  readonly sha256: string;
  readonly size: number;
  /** Every file in the page, by its path under out/renderer, with its SHA-256. */
  readonly files: Readonly<Record<string, string>>;
}

export interface Manifest {
  readonly payload: string;
  readonly signature: string;
}

const HEX64 = /^[0-9a-f]{64}$/u;
const VERSION = /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/u;
/** A file name the archive may hold: no "..", no leading slash, no backslash, only the build's characters. */
const PATH = /^(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)*$/u;
const ASSET = /^renderer-[\w.+-]{1,100}\.bin$/u;
const MAX_FILES = 5000;
const MAX_BYTES = 200 * 1024 * 1024;

export const sha256 = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A payload's fields checked one by one; null for anything else. */
export const parsePayload = (text: string): Payload | null => {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  const { version, contract, file, sha256: sum, size, files } = raw;
  if (typeof version !== "string" || version.length > 200 || !VERSION.test(version)) return null;
  if (typeof contract !== "string" || !HEX64.test(contract)) return null;
  if (typeof file !== "string" || !ASSET.test(file)) return null;
  if (typeof sum !== "string" || !HEX64.test(sum)) return null;
  if (typeof size !== "number" || !Number.isInteger(size) || size <= 0 || size > MAX_BYTES) return null;
  if (!isRecord(files)) return null;
  const entries = Object.entries(files);
  if (entries.length === 0 || entries.length > MAX_FILES || !("index.html" in files)) return null;
  for (const [path, hash] of entries) if (!PATH.test(path) || typeof hash !== "string" || !HEX64.test(hash)) return null;
  return { version, contract, file, sha256: sum, size, files: files as Record<string, string> };
};

/** RSA and EC keys sign a SHA-256 digest; Ed25519 takes no digest. */
const algorithm = (key: KeyObject): string | null => (key.asymmetricKeyType === "ed25519" ? null : "sha256");

const signed = (payload: string): Buffer => Buffer.from(SIGNING_PREFIX + payload, "utf8");

/** The payload renderer.json carries, once its signature checks out with `certificate` (a PEM certificate or public key). */
export const verifyManifest = (body: unknown, certificate: string): Payload | null => {
  if (!isRecord(body) || typeof body["payload"] !== "string" || typeof body["signature"] !== "string") return null;
  const { payload, signature } = body as unknown as Manifest;
  try {
    const key = createPublicKey(certificate);
    if (!verify(algorithm(key), signed(payload), key, Buffer.from(signature, "base64"))) return null;
  } catch {
    return null;
  }
  return parsePayload(payload);
};

/** renderer.json for `payload`, signed with `privateKey` (PEM). For the release's signing job and tests. */
export const signManifest = (payload: Payload, privateKey: string): Manifest => {
  const text = JSON.stringify(payload);
  const key = createPublicKey(privateKey);
  return { payload: text, signature: sign(algorithm(key), signed(text), privateKey).toString("base64") };
};

/** Every file under `dir`, by its path from there ("/"-separated), sorted. Plain readdir and stat: main reads its own
 * files inside the app's asar with it, where Electron's fs answers those two. */
export const filesUnder = (dir: string): Array<string> => {
  const out: Array<string> = [];
  const walk = (rel: string) => {
    for (const name of readdirSync(join(dir, rel))) {
      const path = rel === "" ? name : `${rel}/${name}`;
      const stat = statSync(join(dir, path));
      if (stat.isDirectory()) walk(path);
      else if (stat.isFile()) out.push(path);
    }
  };
  walk("");
  return out.sort();
};

/**
 * What the page may rely on in main and the preload: the SHA-256 of the built main's and preload's code (out/main,
 * out/preload: every .js, .cjs and .mjs file, names and contents; not licenses.md, which the package leaves out). A page built beside the same main and preload sees the same IPC
 * channels, request schemas and answers as the one the app shipped with; any change to either (a new channel, a
 * changed answer) is a new contract, and the page waits for the full update. The build is reproducible, so a commit
 * that changes only the page keeps the contract of the build before it.
 */
export const contractOf = (dirs: Readonly<Record<string, string>>): string => {
  const hash = createHash("sha256");
  for (const name of Object.keys(dirs).sort()) {
    const dir = dirs[name] ?? "";
    for (const path of filesUnder(dir).filter((p) => /\.[cm]?js$/u.test(p))) {
      const data = readFileSync(join(dir, path));
      hash.update(`${name}/${path}\0${String(data.length)}\0`).update(data);
    }
  }
  return hash.digest("hex");
};

/** The archive: MAGIC, then for each file its path's length, the path, its length and its bytes; gzipped. */
export const pack = (files: ReadonlyArray<readonly [string, Uint8Array]>): Buffer => {
  const parts: Array<Uint8Array> = [MAGIC];
  for (const [path, data] of files) {
    const name = Buffer.from(path, "utf8");
    const head = Buffer.alloc(8 + name.length);
    head.writeUInt32BE(name.length, 0);
    name.copy(head, 4);
    head.writeUInt32BE(data.length, 4 + name.length);
    parts.push(head, data);
  }
  return gzipSync(Buffer.concat(parts), { level: 9 });
};

/**
 * The archive's files, each checked against `files` (the signed list): exactly those, with those hashes, or an Error
 * saying what is wrong. Never writes anything.
 */
export const unpack = (archive: Uint8Array, files: Readonly<Record<string, string>>): Map<string, Buffer> | Error => {
  let raw: Buffer;
  try {
    raw = gunzipSync(archive, { maxOutputLength: MAX_BYTES });
  } catch (error) {
    return new Error(`the archive doesn't unzip: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!raw.subarray(0, MAGIC.length).equals(MAGIC)) return new Error("not a renderer archive");
  const out = new Map<string, Buffer>();
  let at = MAGIC.length;
  while (at < raw.length) {
    if (at + 4 > raw.length) return new Error("the archive is cut short");
    const nameLength = raw.readUInt32BE(at);
    if (nameLength === 0 || nameLength > 1024 || at + 8 + nameLength > raw.length) return new Error("the archive is cut short");
    const path = raw.toString("utf8", at + 4, at + 4 + nameLength);
    const dataLength = raw.readUInt32BE(at + 4 + nameLength);
    const start = at + 8 + nameLength;
    if (start + dataLength > raw.length) return new Error("the archive is cut short");
    const want = files[path];
    if (want === undefined || !Object.hasOwn(files, path)) return new Error(`the archive holds ${path}, which the manifest doesn't name`);
    if (out.has(path)) return new Error(`the archive holds ${path} twice`);
    const data = raw.subarray(start, start + dataLength);
    if (sha256(data) !== want) return new Error(`${path} doesn't match the manifest`);
    out.set(path, data);
    at = start + dataLength;
  }
  for (const path of Object.keys(files)) if (!out.has(path)) return new Error(`the archive lacks ${path}`);
  return out;
};
