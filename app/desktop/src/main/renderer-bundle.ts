// A renderer bundle: the built page (out/renderer) published alone, so a running app takes a page-only change without a
// full update (renderer-hot.ts). Node's own modules only: the release's signing job runs this with no npm install, so
// its key is never near npm's packages (scripts/renderer-bundle.ts).
//
// The feed's renderer.json is { payload, signature }: `payload` is the JSON text of a Payload, and `signature` its
// signature, with SIGNING_PREFIX in front, by the phone's over-the-air update key (.github/release/mobile-update.sh).
// The app holds that key's certificate from its build. The prefix keeps a signature made for the phone from ever
// passing here. The payload names the archive (`file`, its SHA-256 and size) and every file in it with its SHA-256,
// and main checks a file against that list each time it serves it, so a file changed on disk is never served.
//
// A sequenced page (format 2) also names, signed with the rest: its `generation`, a number that only grows across every
// page the feed ever serves, a republished one's too, so an app never goes back to an older page on stale metadata;
// its source `commit`; and the exact `electron` it was built for. With `contract`, whose main inlines the digest of the
// shell's native inputs (build.ts SHELL_INPUTS), that is everything of the installed shell the page relies on. A reader
// that predates these fields ignores them and reads the page as before, so one renderer.json serves every installed app.
//
// Beside it, renderer-withdrawn.json, signed the same way under WITHDRAWN_PREFIX, lists the archives the feed withdrew
// (by SHA-256) and a floor generation; it is never pruned, and an app keeps what it read past any manifest.
import { createHash, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

export const SIGNING_PREFIX = "fleetd desktop renderer bundle v1\n";
/** renderer-withdrawn.json's: another domain, so a withdrawal's signature never passes for a page's, nor the other way. */
export const WITHDRAWN_PREFIX = "fleetd desktop renderer withdrawn v1\n";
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
  /** A sequenced page's place: higher than every page the feed served before it. Absent on an unsequenced page. */
  readonly generation?: number;
  /** The commit the page was built from (a sequenced page's). */
  readonly commit?: string;
  /** The Electron the page was built for (a sequenced page's): it applies only in an app running exactly that one. */
  readonly electron?: string;
}

/** renderer-withdrawn.json's payload. */
export interface Withdrawn {
  /** Archives, by SHA-256, never taken nor kept again. */
  readonly withdrawn: ReadonlyArray<string>;
  /** No sequenced page at or below this generation is taken. */
  readonly floor: number;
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
const COMMIT = /^[0-9a-f]{40}$/u;
const ELECTRON = /^\d+\.\d+\.\d+(?:-[\w.]+)?$/u;
const MAX_FILES = 5000;
const MAX_WITHDRAWN = 1024;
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
  const { version, contract, file, sha256: sum, size, files, generation, commit, electron } = raw;
  if (typeof version !== "string" || version.length > 200 || !VERSION.test(version)) return null;
  if (typeof contract !== "string" || !HEX64.test(contract)) return null;
  if (typeof file !== "string" || !ASSET.test(file)) return null;
  if (typeof sum !== "string" || !HEX64.test(sum)) return null;
  if (typeof size !== "number" || !Number.isInteger(size) || size <= 0 || size > MAX_BYTES) return null;
  if (!isRecord(files)) return null;
  const entries = Object.entries(files);
  if (entries.length === 0 || entries.length > MAX_FILES || !("index.html" in files)) return null;
  for (const [path, hash] of entries) if (!PATH.test(path) || typeof hash !== "string" || !HEX64.test(hash)) return null;
  const page = { version, contract, file, sha256: sum, size, files: files as Record<string, string> };
  // Unsequenced (format 1): none of the sequenced fields. Any of them makes it sequenced, and then each must be right.
  if (generation === undefined && commit === undefined && electron === undefined) return page;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) return null;
  if (typeof commit !== "string" || !COMMIT.test(commit)) return null;
  if (typeof electron !== "string" || electron.length > 64 || !ELECTRON.test(electron)) return null;
  return { ...page, generation, commit, electron };
};

/** A withdrawal list's fields checked; null for anything else. */
export const parseWithdrawn = (text: string): Withdrawn | null => {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  const { withdrawn, floor } = raw;
  if (!Array.isArray(withdrawn) || withdrawn.length > MAX_WITHDRAWN) return null;
  if (!withdrawn.every((w): w is string => typeof w === "string" && HEX64.test(w))) return null;
  if (typeof floor !== "number" || !Number.isSafeInteger(floor) || floor < 0) return null;
  return { withdrawn, floor };
};

/** Whether the page is sequenced (format 2): it carries its generation, commit and Electron. */
export const sequenced = (payload: Payload): payload is Payload & { readonly generation: number; readonly commit: string; readonly electron: string } =>
  payload.generation !== undefined;

/** RSA and EC keys sign a SHA-256 digest; Ed25519 takes no digest. */
const algorithm = (key: KeyObject): string | null => (key.asymmetricKeyType === "ed25519" ? null : "sha256");

/** `body`'s payload text, once its signature over `prefix` + it checks out with `certificate`; else null. */
const signedText = (body: unknown, certificate: string, prefix: string): string | null => {
  if (!isRecord(body) || typeof body["payload"] !== "string" || typeof body["signature"] !== "string") return null;
  const { payload, signature } = body as unknown as Manifest;
  try {
    const key = createPublicKey(certificate);
    return verify(algorithm(key), Buffer.from(prefix + payload, "utf8"), key, Buffer.from(signature, "base64")) ? payload : null;
  } catch {
    return null;
  }
};

const signText = (text: string, privateKey: string, prefix: string): Manifest => {
  const key = createPublicKey(privateKey);
  return { payload: text, signature: sign(algorithm(key), Buffer.from(prefix + text, "utf8"), privateKey).toString("base64") };
};

/** The payload renderer.json carries, once its signature checks out with `certificate` (a PEM certificate or public key). */
export const verifyManifest = (body: unknown, certificate: string): Payload | null => {
  const text = signedText(body, certificate, SIGNING_PREFIX);
  return text === null ? null : parsePayload(text);
};

/** renderer.json for `payload`, signed with `privateKey` (PEM). For the release's signing job and tests. */
export const signManifest = (payload: Payload, privateKey: string): Manifest => signText(JSON.stringify(payload), privateKey, SIGNING_PREFIX);

/** The list renderer-withdrawn.json carries, once its signature checks out with `certificate`. */
export const verifyWithdrawn = (body: unknown, certificate: string): Withdrawn | null => {
  const text = signedText(body, certificate, WITHDRAWN_PREFIX);
  return text === null ? null : parseWithdrawn(text);
};

/** renderer-withdrawn.json for `list`, signed with `privateKey` (PEM). For the release's signing job and tests. */
export const signWithdrawn = (list: Withdrawn, privateKey: string): Manifest => signText(JSON.stringify(list), privateKey, WITHDRAWN_PREFIX);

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
